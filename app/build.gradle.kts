import java.util.Properties

plugins {
  alias(libs.plugins.android.application)
  alias(libs.plugins.kotlin.compose)
  alias(libs.plugins.google.devtools.ksp)
}

// Room writes one JSON per schema version here, and they are committed. A migration is written from
// the generated createSql rather than typed by hand, and `sqlDelimiter` keeps the test that replays
// an old database honest: if the checked-in schema and the code disagree, the build says so instead
// of silently handing back the destructive-migration behaviour this replaced.
ksp {
  arg("room.schemaLocation", "$projectDir/schemas")
}

android {
  namespace = "com.bylane.app"
  compileSdk { version = release(37) { minorApiLevel = 2 } }

  defaultConfig {
    applicationId = "com.pulsedrop.app" // kept: APK auto-update identity; see docs/REBRAND.md
    minSdk = 24
    targetSdk = 36
    versionCode = 15
    versionName = "2.2.0"

    // The version is part of the launcher name rather than a screen to dig through: two builds
    // installed side by side are otherwise indistinguishable, and a beta next to the release is
    // exactly when you need to know which one you are looking at. Generated from `versionName`
    // above instead of typed into strings.xml, so the name cannot lag the version it reports.
    resValue("string", "app_name", "ByLane ${checkNotNull(versionName)}")

    testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"

    // Where a first install is announced, and where the public install count is shown. Both belong
    // to the stats site, so they are filled in from that address once it exists — while they are
    // blank the reporter has nothing to say and stays out of the way entirely.
    buildConfigField("String", "INSTALL_PING_URL", "\"\"")
    buildConfigField("String", "INSTALL_STATS_URL", "\"\"")
  }

  // Release is signed only when an upload key is actually present, so a fresh clone with no
  // keystore and no signing.properties still produces a buildable unsigned release.
  signingConfigs {
    create("release") {
      val propsFile = rootProject.file("signing.properties")
      val props = Properties().apply {
        if (propsFile.exists()) propsFile.inputStream().use { load(it) }
      }
      val lookup: (String) -> String? = { key ->
        System.getenv(key)?.takeIf { it.isNotBlank() } ?: props.getProperty(key)?.takeIf { it.isNotBlank() }
      }
      val keystorePath = lookup("KEYSTORE_PATH") ?: "my-upload-key.jks"
      val keystoreFile =
        file(if (File(keystorePath).isAbsolute) keystorePath else rootProject.file(keystorePath))
      if (keystoreFile.exists()) {
        storeFile = keystoreFile
        storePassword = lookup("STORE_PASSWORD")
        keyAlias = lookup("KEY_ALIAS") ?: "upload"
        keyPassword = lookup("KEY_PASSWORD")
        enableV1Signing = true
        enableV2Signing = true
        enableV3Signing = true
      }
    }
  }

  buildTypes {
    release {
      isCrunchPngs = false
      isMinifyEnabled = false
      proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
      signingConfigs.findByName("release")
        ?.takeIf { it.storeFile?.exists() == true }
        ?.let { signingConfig = it }
    }
    // Debug intentionally uses AGP's built-in signing config, which generates
    // ~/.android/debug.keystore on demand. A repo-committed debug keystore would not survive
    // a fresh clone.
    debug { }
  }
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_11
    targetCompatibility = JavaVersion.VERSION_11
  }
  buildFeatures {
    compose = true
    buildConfig = true
    // AGP 9 will not accept a generated resource (`app_name` below) until it is asked for.
    resValues = true
  }
  testOptions { unitTests { isIncludeAndroidResources = true } }
  dependenciesInfo {
    includeInApk = false
    includeInBundle = true
  }
}

dependencies {
  implementation(platform(libs.androidx.compose.bom))
  implementation(libs.androidx.activity.compose)
  implementation(libs.androidx.compose.material.icons.core)
  implementation(libs.androidx.compose.material.icons.extended)
  implementation(libs.androidx.compose.material3)
  implementation(libs.androidx.compose.ui)
  implementation(libs.androidx.compose.ui.graphics)
  implementation(libs.androidx.compose.ui.tooling.preview)
  implementation(libs.androidx.core.ktx)
  implementation(libs.androidx.lifecycle.runtime.compose)
  implementation(libs.androidx.lifecycle.runtime.ktx)
  implementation(libs.androidx.lifecycle.viewmodel.compose)
  implementation(libs.androidx.navigation.compose)
  implementation(libs.androidx.room.ktx)
  implementation(libs.androidx.room.runtime)
  implementation(libs.coil.compose)
  implementation(libs.kotlinx.coroutines.android)
  implementation(libs.kotlinx.coroutines.core)
  implementation(libs.nanohttpd)
  // Self-signed LAN TLS: browsers only hand over mic/camera/screen on a secure origin,
  // and the embedded server is the only way a PC reaches this phone.
  implementation(libs.bcpkix)
  implementation(libs.okhttp)
  implementation(libs.conscrypt.android)
  implementation(libs.androidx.biometric)
  implementation(libs.zxing.android.embedded)
  implementation(libs.zxing.core)
  testImplementation(libs.androidx.compose.ui.test.junit4)
  testImplementation(libs.androidx.core)
  testImplementation(libs.androidx.junit)
  testImplementation(libs.junit)
  testImplementation(libs.kotlinx.coroutines.test)
  testImplementation(libs.robolectric)
  androidTestImplementation(platform(libs.androidx.compose.bom))
  androidTestImplementation(libs.androidx.compose.ui.test.junit4)
  androidTestImplementation(libs.androidx.espresso.core)
  androidTestImplementation(libs.androidx.junit)
  androidTestImplementation(libs.androidx.runner)
  debugImplementation(libs.androidx.compose.ui.test.manifest)
  debugImplementation(libs.androidx.compose.ui.tooling)
  "ksp"(libs.androidx.room.compiler)
}

// Keep the bundled conscrypt-android off the host-side unit-test classpaths. It ships
// Android-ABI native libraries that cannot load on the CI JVM, and its org.conscrypt
// classes shadow the JVM Conscrypt (conscrypt-openjdk-uber) that Robolectric itself
// installs as a JCA provider — whichever copy the classloader picks first wins for
// both, so Robolectric's own provider setup can die with UnsatisfiedLinkError before
// any test runs, and PulseDropApp.onCreate (instantiated by every Robolectric test)
// must never try to register the Android build in the JVM-global provider list.
// Robolectric's copy stays on the test classpath, so org.conscrypt still resolves in
// tests; the APK and instrumented (androidTest) classpaths are untouched.
configurations.configureEach {
  if (name.contains("UnitTest")) {
    exclude(mapOf("group" to "org.conscrypt", "module" to "conscrypt-android"))
  }
}

// Robolectric accumulates every sandbox it builds inside one test JVM; near the tail of the
// suite that GC-thrashes and Compose's busy-wait idle check livelocks (AppNotIdle with an empty
// idle-condition list — green standalone, red only late in a full run). A bigger heap delays it;
// one JVM per test class prevents it — every Compose sandbox then dies with its class.
//
// The --add-opens set is Robolectric's documented requirement on JDK 17+:
// its sandbox reflectively accesses JDK internals (java.lang/java.io/java.security/…), and
// without these the reflective calls throw IllegalAccessException. 4.16.1 got away without
// them on this suite; 4.17 does not. MaxMetaspaceSize is raised for the same bump: the
// SDK 36 android-all sandbox plus the Bouncy Castle multi-release jars load enough
// classes per forked JVM to hit the default metaspace cap (OutOfMemoryError: Metaspace).
//
// Test JVM is pinned to Java 21 even though the Gradle daemon runs on 25
// (gradle/gradle-daemon-jvm.properties): Robolectric's SDK 36 sandbox requires Java 21,
// and on 25 its reflective/native access hits the newer JDK's restrictions
// (IllegalAccessException across the Robolectric suite). CI already installs Temurin 21,
// and the foojay resolver in settings.gradle.kts can provision it anywhere else.
val javaToolchains = extensions.getByType(JavaToolchainService::class.java)
tasks.withType<Test> {
  maxHeapSize = "2g"
  setForkEvery(1L)
  javaLauncher.set(
    javaToolchains.launcherFor {
      languageVersion.set(JavaLanguageVersion.of(21))
    }
  )
  jvmArgs(
    "--add-opens=java.base/java.lang=ALL-UNNAMED",
    "--add-opens=java.base/java.util=ALL-UNNAMED",
    "--add-opens=java.base/java.io=ALL-UNNAMED",
    "--add-opens=java.base/java.net=ALL-UNNAMED",
    "--add-opens=java.base/java.security=ALL-UNNAMED",
    "--add-opens=java.base/java.text=ALL-UNNAMED",
    "--add-opens=java.base/jdk.internal.access=ALL-UNNAMED",
    "--add-opens=java.desktop/java.awt.font=ALL-UNNAMED",
    "--add-opens=jdk.compiler/com.sun.tools.javac.api=ALL-UNNAMED",
    "-XX:MaxMetaspaceSize=1g",
  )
}

// CI diagnostics: surface the root-cause failure chain as a GitHub annotation so a
// red run is diagnosable from the checks API without opening the job log.
tasks.withType<Test> {
  testLogging {
    events("failed")
    exceptionFormat = org.gradle.api.tasks.testing.logging.TestExceptionFormat.FULL
    showCauses = true
    showStackTraces = true
  }
}
@Suppress("DEPRECATION")
gradle.buildFinished {
  failure?.let { root ->
    val chain = generateSequence(root) { it.cause }.take(6)
      .joinToString(" <- ") { "${it.javaClass.simpleName}: ${it.message}" }
    val escaped = chain.replace("%", "%25").replace("\r", "%0D").replace("\n", "%0A").take(4000)
    println("::error title=Build failure::$escaped")
    // List failing tests from the JUnit XML reports as annotations too.
    val reports = fileTree(layout.buildDirectory.dir("test-results")) { include("**/TEST-*.xml") }
    var shown = 0
    reports.forEach { report ->
      val text = report.readText()
      Regex("<testcase name=\"([^\"]+)\" classname=\"([^\"]+)\"[^>]*>(.*?)</testcase>", RegexOption.DOT_MATCHES_ALL)
        .findAll(text).forEach { tc ->
          if (tc.groupValues[3].contains("<failure") || tc.groupValues[3].contains("<error")) {
            if (shown < 30) {
              val msg = Regex("message=\"([^\"]*)\"").find(tc.groupValues[3])?.groupValues?.get(1) ?: ""
              val line = "${tc.groupValues[2]}.${tc.groupValues[1]}: $msg"
                .replace("%", "%25").replace("\r", "%0D").replace("\n", "%0A").take(900)
              println("::error title=Failing test::$line")
            }
            shown++
          }
        }
    }
    if (shown > 0) println("::error title=Failing tests total::$shown")
  }
}
