plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "ai.laion.dreame"
    compileSdk = 34

    defaultConfig {
        applicationId = "ai.laion.dreame"
        minSdk = 26
        targetSdk = 34
        versionCode = 15
        versionName = "1.12.0"
    }

    signingConfigs {
        create("dreameRelease") {
            val ksPath = System.getenv("DREAME_KEYSTORE_PATH") ?: "${projectDir}/dreame-release.keystore"
            val ksPass = System.getenv("DREAME_KEYSTORE_PASS")
            val keyPass = System.getenv("DREAME_KEY_PASS") ?: ksPass
            val ksFile = file(ksPath)
            if (ksFile.exists() && !ksPass.isNullOrBlank()) {
                storeFile = ksFile
                storePassword = ksPass
                keyAlias = System.getenv("DREAME_KEY_ALIAS") ?: "dreame"
                keyPassword = keyPass
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            isShrinkResources = false
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
            val ksPath = System.getenv("DREAME_KEYSTORE_PATH") ?: "${projectDir}/dreame-release.keystore"
            val ksPass = System.getenv("DREAME_KEYSTORE_PASS")
            signingConfig = if (file(ksPath).exists() && !ksPass.isNullOrBlank()) {
                signingConfigs.getByName("dreameRelease")
            } else {
                signingConfigs.getByName("debug")
            }
        }
        debug {
            isDebuggable = true
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }

    packaging {
        resources {
            excludes += "/META-INF/{AL2.0,LGPL2.1}"
        }
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("androidx.activity:activity-ktx:1.9.0")
    implementation("androidx.webkit:webkit:1.11.0")
    implementation("com.google.android.material:material:1.12.0")
}
