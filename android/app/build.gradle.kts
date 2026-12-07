plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.android)
    alias(libs.plugins.kotlin.compose)
    alias(libs.plugins.kotlin.serialization)
}

// Версия APK выводится из git и никогда не уменьшается. versionCode — commit-time
// HEAD (epoch seconds) как база, но не ниже сохранённого high-water mark в
// android/.version-code: сборка из ветки позади main не даёт downgrade при
// установке поверх уже доставленного APK (B1). Без git — safe fallback.
fun gitOutput(vararg args: String): String? = runCatching {
    val process = ProcessBuilder(listOf("git") + args)
        .directory(rootProject.projectDir)
        .redirectErrorStream(true)
        .start()
    val output = process.inputStream.bufferedReader().readText().trim()
    if (process.waitFor() == 0) output.takeIf { it.isNotEmpty() } else null
}.getOrNull()

val gitBuildNumber = gitOutput("rev-list", "--count", "HEAD")?.toIntOrNull()
val gitCommitEpoch = gitOutput("log", "-1", "--format=%ct")?.toLongOrNull()
val versionMarkFile = rootProject.file(".version-code")
val versionMark = runCatching {
    versionMarkFile.takeIf { it.isFile }?.readText()?.trim()?.toIntOrNull()
}.getOrNull() ?: 0
// versionCode должен помещаться в int (Android max 2_100_000_000).
val appVersionCode = maxOf(gitCommitEpoch?.coerceAtMost(2_100_000_000L)?.toInt() ?: 3, versionMark)
runCatching { versionMarkFile.writeText(appVersionCode.toString()) }
val appVersionName = gitBuildNumber?.let { "1.1.$it" } ?: "1.1.0"

// B8/B18: release-подпись — только приватный ключ вне репозитория. Debug.jks
// остаётся для dev; без ключа release собирается debug-подписью (CI-smoke), но
// доставлять такой APK нельзя. Ключ задаётся gradle-property или env.
fun secret(name: String): String? =
    (project.findProperty(name) as String?)?.takeIf { it.isNotBlank() } ?: System.getenv(name)?.takeIf { it.isNotBlank() }

val releaseStoreFile = secret("ARTEL_RELEASE_STORE_FILE")
val releaseStorePassword = secret("ARTEL_RELEASE_STORE_PASSWORD")
val releaseKeyAlias = secret("ARTEL_RELEASE_KEY_ALIAS")
val releaseKeyPassword = secret("ARTEL_RELEASE_KEY_PASSWORD")
val hasReleaseSigning =
    releaseStoreFile != null && releaseStorePassword != null &&
        releaseKeyAlias != null && releaseKeyPassword != null

android {
    namespace = "ru.memo7.artel"
    compileSdk = 36

    defaultConfig {
        applicationId = "ru.memo7.artel"
        minSdk = 26
        targetSdk = 36
        versionCode = appVersionCode
        versionName = appVersionName
    }

    // Единый debug-ключ в репозитории: APK, собранные на сервере и на Windows,
    // обновляют друг друга. Это НЕ release-ключ, пароль публичный (android).
    signingConfigs {
        getByName("debug") {
            storeFile = rootProject.file("keystore/debug.jks")
            storePassword = "android"
            keyAlias = "androiddebugkey"
            keyPassword = "android"
        }
        if (hasReleaseSigning) {
            create("release") {
                storeFile = file(releaseStoreFile!!)
                storePassword = releaseStorePassword
                keyAlias = releaseKeyAlias
                keyPassword = releaseKeyPassword
            }
        }
    }

    buildTypes {
        debug {
            signingConfig = signingConfigs.getByName("debug")
        }
        release {
            // B18: R8 + shrinkResources; при наличии ключа — приватная подпись (B8).
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            signingConfig = if (hasReleaseSigning) {
                signingConfigs.getByName("release")
            } else {
                logger.warn("ARTEL_RELEASE_* не заданы: release подписан debug-ключом и НЕ годен для доставки")
                signingConfigs.getByName("debug")
            }
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }

    buildFeatures {
        compose = true
    }

    lint {
        checkReleaseBuilds = true
        abortOnError = true
    }
}

dependencies {
    implementation(libs.androidx.core.ktx)
    implementation(libs.androidx.lifecycle.runtime.ktx)
    implementation(libs.androidx.lifecycle.viewmodel.compose)
    implementation(libs.androidx.lifecycle.runtime.compose)
    implementation(libs.androidx.activity.compose)

    implementation(platform(libs.androidx.compose.bom))
    implementation(libs.androidx.ui)
    implementation(libs.androidx.ui.graphics)
    implementation(libs.androidx.ui.tooling.preview)
    implementation(libs.androidx.material3)
    implementation(libs.androidx.material.icons.extended)
    debugImplementation(libs.androidx.ui.tooling)

    implementation(libs.androidx.navigation.compose)
    implementation(libs.androidx.datastore.preferences)

    implementation(libs.retrofit)
    implementation(libs.retrofit.kotlinx.serialization)
    implementation(libs.okhttp)
    implementation(libs.kotlinx.serialization.json)
    implementation(libs.kotlinx.coroutines.android)

    testImplementation(libs.junit)
    testImplementation(libs.kotlinx.coroutines.test)
    testImplementation(libs.okhttp.mockwebserver)
    testImplementation(libs.robolectric)
}
