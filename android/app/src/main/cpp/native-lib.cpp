#include <jni.h>
#include <csignal>
#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>
#include <unistd.h>
#include <pthread.h>
#include <android/log.h>
#include "node.h"
#include "uv.h"

namespace node {
    class SnapshotData;
    NODE_EXTERN int LoadSnapshotDataAndRun(
        const SnapshotData** snapshot_data_ptr,
        const InitializationResult* result);
}

namespace {
    constexpr const char* LOG_TAG = "MirrorGramNode";
    int pipeStdout[2] = {-1, -1};
    int pipeStderr[2] = {-1, -1};
    bool redirectStarted = false;

    // Signals used by Android's ART runtime for implicit null checks, stack overflow checks,
    // thread suspension, GC, and ANR dumps. Node.js must NEVER overwrite or reset these.
    constexpr int kArtManagedSignals[] = {
        SIGSEGV,
        SIGBUS,
        SIGILL,
        SIGFPE,
        SIGABRT,
        SIGQUIT,
        SIGUSR1,
        SIGSYS
    };
    constexpr size_t kArtSignalCount = sizeof(kArtManagedSignals) / sizeof(kArtManagedSignals[0]);

    struct SavedSignalHandlers {
        struct sigaction actions[kArtSignalCount];
        bool valid[kArtSignalCount];
        sigset_t threadMask;
        bool hasMask;
    };

    void saveArtSignalHandlers(SavedSignalHandlers* out) {
        out->hasMask = (pthread_sigmask(SIG_SETMASK, nullptr, &out->threadMask) == 0);
        for (size_t i = 0; i < kArtSignalCount; ++i) {
            std::memset(&out->actions[i], 0, sizeof(struct sigaction));
            out->valid[i] = (sigaction(kArtManagedSignals[i], nullptr, &out->actions[i]) == 0);
        }
    }

    void restoreArtSignalHandlers(const SavedSignalHandlers& saved) {
        if (saved.hasMask) {
            pthread_sigmask(SIG_SETMASK, &saved.threadMask, nullptr);
        }
        for (size_t i = 0; i < kArtSignalCount; ++i) {
            if (!saved.valid[i]) continue;
            sigaction(kArtManagedSignals[i], &saved.actions[i], nullptr);
        }
        // Ignore broken-pipe signals on socket writes without disturbing ART signals
        struct sigaction ignorePipe;
        std::memset(&ignorePipe, 0, sizeof(ignorePipe));
        ignorePipe.sa_handler = SIG_IGN;
        sigemptyset(&ignorePipe.sa_mask);
        sigaction(SIGPIPE, &ignorePipe, nullptr);
    }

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

    std::string workingDirectory;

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
                    if (key == "PWD" && !val.empty()) {
                        workingDirectory = val;
                    } else if (key == "HOME" && workingDirectory.empty() && !val.empty()) {
                        workingDirectory = val;
                    }
                }
                env->ReleaseStringUTFChars(jEntry, rawEntry);
            }
            env->DeleteLocalRef(jEntry);
        }
    }

    // Ensure process.cwd() points to a valid writable app directory rather than "/"
    if (!workingDirectory.empty()) {
        chdir(workingDirectory.c_str());
    }

    // Build contiguous argv buffer + trailing nullptr sentinel required by uv_setup_args()
    jsize argc = arguments != nullptr ? env->GetArrayLength(arguments) : 0;
    std::vector<std::string> argStrings;
    argStrings.reserve(static_cast<size_t>(argc));

    size_t totalBytes = 0;
    for (jsize i = 0; i < argc; ++i) {
        auto jArg = reinterpret_cast<jstring>(env->GetObjectArrayElement(arguments, i));
        const char* rawArg = jArg ? env->GetStringUTFChars(jArg, nullptr) : nullptr;
        std::string s = rawArg ? std::string(rawArg) : std::string();
        if (rawArg) {
            env->ReleaseStringUTFChars(jArg, rawArg);
        }
        if (jArg) {
            env->DeleteLocalRef(jArg);
        }
        totalBytes += s.size() + 1;
        argStrings.push_back(std::move(s));
    }

    std::vector<char> contiguousBuffer(totalBytes > 0 ? totalBytes : 1, '\0');
    std::vector<char*> argv(static_cast<size_t>(argc) + 1, nullptr);

    size_t offset = 0;
    for (size_t i = 0; i < argStrings.size(); ++i) {
        argv[i] = contiguousBuffer.data() + offset;
        std::memcpy(argv[i], argStrings[i].c_str(), argStrings[i].size() + 1);
        offset += argStrings[i].size() + 1;
    }
    argv[static_cast<size_t>(argc)] = nullptr;

    // Preserve Android ART's JVM signal handlers across Node.js initialization
    SavedSignalHandlers savedSignals;
    saveArtSignalHandlers(&savedSignals);

    char** setupArgv = uv_setup_args(static_cast<int>(argc), argv.data());
    std::vector<std::string> nodeArgs;
    nodeArgs.reserve(static_cast<size_t>(argc));
    for (int i = 0; i < static_cast<int>(argc); ++i) {
        nodeArgs.emplace_back(setupArgv && setupArgv[i] ? setupArgv[i] : argStrings[static_cast<size_t>(i)]);
    }

    // Pass kNoDefaultSignalHandling and kNoStdioInitialization so Node.js does NOT reset
    // Android ART's SIGSEGV / SIGBUS / SIGQUIT handlers or install TrapWebAssemblyOrContinue
    auto initResult = node::InitializeOncePerProcess(
        nodeArgs,
        {
            node::ProcessInitializationFlags::kNoDefaultSignalHandling,
            node::ProcessInitializationFlags::kNoStdioInitialization
        }
    );

    restoreArtSignalHandlers(savedSignals);

    if (!initResult) {
        __android_log_write(ANDROID_LOG_ERROR, LOG_TAG, "InitializeOncePerProcess returned null");
        return 1;
    }

    for (const std::string& error : initResult->errors()) {
        __android_log_print(ANDROID_LOG_WARN, LOG_TAG, "Node init: %s", error.c_str());
    }

    if (initResult->early_return()) {
        int code = initResult->exit_code();
        node::TearDownOncePerProcess();
        return code;
    }

    uv_loop_configure(uv_default_loop(), UV_METRICS_IDLE_TIME);

    const node::SnapshotData* snapshotData = nullptr;
    int exitCode = node::LoadSnapshotDataAndRun(&snapshotData, initResult.get());

    node::TearDownOncePerProcess();
    return exitCode;
}
