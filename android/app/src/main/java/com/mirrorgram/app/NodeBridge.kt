package com.mirrorgram.app

object NodeBridge {
    init {
        System.loadLibrary("node")
        System.loadLibrary("native-lib")
    }

    external fun startNodeWithArguments(
        arguments: Array<String>,
        envVars: Array<String>
    ): Int
}
