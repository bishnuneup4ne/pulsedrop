package com.pulsedrop.app

import android.app.Application
import com.pulsedrop.app.diag.CrashReporter
import com.pulsedrop.app.security.ConscryptProvider

class PulseDropApp : Application() {
    override fun onCreate() {
        super.onCreate()
        // Before anything else can throw, so a failure during start-up is still a report.
        CrashReporter.install(this)
        // Before any network client is built, so TLS negotiates the
        // post-quantum hybrid group from the bundled provider. Non-fatal
        // on failure: platform TLS remains as the fallback.
        ConscryptProvider.install()
    }
}
