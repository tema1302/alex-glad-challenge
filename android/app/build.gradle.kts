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
    }

    buildTypes {
        debug {
            signingConfig = signingConfigs.getByName("debug")
        }
        release {
            isMinifyEnabled = false
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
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
        checkReleaseBuilds = false
        abortOnError = false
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
    implementation(libs.okhttp.logging)
    implementation(libs.kotlinx.serialization.json)
    implementation(libs.kotlinx.coroutines.android)

    testImplementation(libs.junit)
    testImplementation(libs.kotlinx.coroutines.test)
    testImplementation(libs.okhttp.mockwebserver)
    testImplementation(libs.robolectric)
}
