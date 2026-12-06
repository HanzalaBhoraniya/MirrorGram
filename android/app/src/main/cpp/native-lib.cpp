#include <jni.h>
#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>
#include <unistd.h>
#include <pthread.h>
#include <android/log.h>
#include "node.h"

namespace {
    constexpr const char* LOG_TAG = "MirrorGramNode";
    int pipeStdout[2] = {-1, -1};
    int pipeStderr[2] = {-1, -1};
    bool redirectStarted = false;

    void* logReaderThread(void* arg) {
        int fd = *reinterpret_cast<int*>(arg);
        char buffer[1024];
        ssize_t n;
        while ((n = read(fd, buffer, sizeof(buffer) - 1)) > 0) {
            if (buffer[n - 1] == '\n') {
                --n;
            }
            buffer[n] = '\0';
            __android_log_write(ANDROID_LOG_INFO, LOG_TAG, buffer);
        }
        return nullptr;
    }

    void startStdioRedirect() {
        if (redirectStarted) return;
        redirectStarted = true;

        setvbuf(stdout, nullptr, _IOLBF, 0);
        setvbuf(stderr, nullptr, _IOLBF, 0);

        if (pipe(pipeStdout) == 0) {
            dup2(pipeStdout[1], STDOUT_FILENO);
            pthread_t tOut;
            pthread_create(&tOut, nullptr, logReaderThread, &pipeStdout[0]);
            pthread_detach(tOut);
        }
        if (pipe(pipeStderr) == 0) {
            dup2(pipeStderr[1], STDERR_FILENO);
            pthread_t tErr;
            pthread_create(&tErr, nullptr, logReaderThread, &pipeStderr[0]);
            pthread_detach(tErr);
        }
    }
}

extern "C" JNIEXPORT jint JNICALL
Java_com_mirrorgram_app_NodeBridge_startNodeWithArguments(
        JNIEnv* env,
        jobject /* this */,
        jobjectArray arguments,
        jobjectArray envVars) {

    startStdioRedirect();

    // Apply environment variables (KEY=VALUE) before starting Node.js
    if (envVars != nullptr) {
        jsize envCount = env->GetArrayLength(envVars);
        for (jsize i = 0; i < envCount; ++i) {
            auto jEntry = reinterpret_cast<jstring>(env->GetObjectArrayElement(envVars, i));
            if (!jEntry) continue;
            const char* rawEntry = env->GetStringUTFChars(jEntry, nullptr);
            if (rawEntry) {
                std::string entry(rawEntry);
                auto eqPos = entry.find('=');
                if (eqPos != std::string::npos && eqPos > 0) {
                    std::string key = entry.substr(0, eqPos);
                    std::string val = entry.substr(eqPos + 1);
                    setenv(key.c_str(), val.c_str(), 1);
                }
                env->ReleaseStringUTFChars(jEntry, rawEntry);
            }
            env->DeleteLocalRef(jEntry);
        }
    }

    // Build contiguous argv buffer required by libuv's uv_setup_args()
    jsize argc = env->GetArrayLength(arguments);
    std::vector<std::string> argStrings;
    argStrings.reserve(static_cast<size_t>(argc));

    size_t totalBytes = 0;
    for (jsize i = 0; i < argc; ++i) {
        auto jArg = reinterpret_cast<jstring>(env->GetObjectArrayElement(arguments, i));
        const char* rawArg = env->GetStringUTFChars(jArg, nullptr);
        std::string s = rawArg ? std::string(rawArg) : std::string();
        if (rawArg) {
            env->ReleaseStringUTFChars(jArg, rawArg);
        }
        env->DeleteLocalRef(jArg);
        totalBytes += s.size() + 1;
        argStrings.push_back(std::move(s));
    }

    std::vector<char> contiguousBuffer(totalBytes > 0 ? totalBytes : 1, '\0');
    std::vector<char*> argv(static_cast<size_t>(argc), nullptr);

    size_t offset = 0;
    for (size_t i = 0; i < argStrings.size(); ++i) {
        argv[i] = contiguousBuffer.data() + offset;
        std::memcpy(argv[i], argStrings[i].c_str(), argStrings[i].size() + 1);
        offset += argStrings[i].size() + 1;
    }

    return node::Start(static_cast<int>(argc), argv.data());
}
