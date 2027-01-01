package com.pulsedrop.app.update

import org.junit.Assert.assertEquals
import org.junit.Test

/**
 * The updater must poll the repository under its current name. GitHub redirects
 * the old `pulsedrop` path only until someone creates a new repo with that name,
 * at which point installed apps would silently check the wrong project's
 * releases for an APK to download and install.
 */
class UpdateManagerRepoTest {

    @Test
    fun `updater polls the renamed bylane repository, not the pulsedrop redirect`() {
        assertEquals("bishnuneup4ne/bylane", UpdateManager.REPO)
    }
}
