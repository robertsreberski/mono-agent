/* macOS managed worker trampoline. This ABI is intentionally independent of
 * Node and the runtime closure: changing the installed binary invalidates its
 * ad-hoc code identity. This is not a security boundary against the owner of
 * the worker/runtime/config; it is not a general command runner either. */
#include <errno.h>
#include <limits.h>
#include <mach-o/dyld.h>
#include <signal.h>
#include <spawn.h>
#include <stdbool.h>
#include <stdint.h>
#include <stddef.h>

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

#define ENV_PATH "/usr/bin/env"
#define AGENT_MARKER "MONO_AGENT_MANAGED_WORKER"
#define WEB_MARKER "MONO_AGENT_MANAGED_WEB_WORKER"

static bool clean(const char *text) {
    for (const unsigned char *p = (const unsigned char *)text; *p; ++p) {
        if (*p < 32 || *p == 127) return false;
    }
    return true;
}

static bool absolute(const char *path) {
    if (*path != '/') return false;
    for (const char *p = path + 1; *p;) {
        size_t length = strcspn(p, "/");
        if (!length || (length == 1 && p[0] == '.')
            || (length == 2 && p[0] == '.' && p[1] == '.')) return false;
        p += length;
        if (*p == '/') ++p;
    }
    return true;
}

static bool ends_with(const char *value, const char *suffix) {
    size_t length = strlen(value), suffix_length = strlen(suffix);
    return length >= suffix_length && !strcmp(value + length - suffix_length, suffix);
}

static bool name_is(const char *assignment, size_t length, const char *name) {
    return strlen(name) == length && !strncmp(assignment, name, length);
}

static bool allowed_name(const char *assignment, size_t length, bool web) {
    /* Keep synchronized with BACKGROUND_OPERATIONAL_ENV_NAMES and the explicit
     * web additions. Never admit loader or Node startup variables. */
    const char * const operational[] = {
        "APPDATA", "COLORTERM", "COMSPEC", "ComSpec", "FORCE_COLOR", "HOME",
        "HOMEDRIVE", "HOMEPATH", "LANG", "LANGUAGE", "LC_ALL", "LC_CTYPE",
        "LOCALAPPDATA", "LOGNAME", "NO_COLOR", "PATH", "PATHEXT", "PROGRAMDATA",
        "SHELL", "SYSTEMROOT", "SystemRoot", "TEMP", "TERM", "TMP", "TMPDIR",
        "USER", "USERNAME", "USERPROFILE",
    };
    for (size_t i = 0; i < sizeof operational / sizeof *operational; ++i) {
        if (name_is(assignment, length, operational[i])) return true;
    }
    if (!web) return name_is(assignment, length, AGENT_MARKER);
    return name_is(assignment, length, WEB_MARKER)
        || name_is(assignment, length, "MONO_AGENT_GLOBAL_TRACE_REGISTRY_DIR")
        || name_is(assignment, length, "MONO_AGENT_WEB_ALLOWED_HOSTS")
        || name_is(assignment, length, "MONO_AGENT_WEB_PUSH_SUBJECT")
        || name_is(assignment, length, "MONO_AGENT_WEB_APPEARANCE_STARTUP");
}

static bool proof(const char *value) {
    return *value && value[strspn(value,
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_")] == '\0';
}

/* Find the signed binding relative to our own Mach-O, never relative to cwd,
 * argv[0], or HOME. The state root also anchors the managed closure lookup. */
static bool read_identity(bool *web, char *config, char *runtime_prefix) {
    char executable[PATH_MAX], path[PATH_MAX];
    uint32_t size = sizeof executable;
    if (_NSGetExecutablePath(executable, &size) || !realpath(executable, path)) return false;
    const char *suffix = ".app/Contents/MacOS/launcher";
    if (!ends_with(path, suffix)) return false;
    const char *bundle = path + strlen(path) - strlen(suffix);
    while (bundle > path && bundle[-1] != '/') --bundle;
    if (bundle == path || *bundle == '.') return false;
    const char *end = bundle - 1;
    const char *label = end;
    while (label > path && label[-1] != '/') --label;
    const char *anchor = "/.mono-agent/launchers/";
    if (label == end || label - path <= (ptrdiff_t)strlen(anchor)
        || strncmp(label - strlen(anchor), anchor, strlen(anchor))) return false;
    const char *console_label = "com.mono-agent-web";
    *web = (size_t)(end - label) == strlen(console_label)
        && !strncmp(label, console_label, strlen(console_label));
    int length = snprintf(runtime_prefix, PATH_MAX, "%.*s/.mono-agent/runtimes/agent-app/",
        (int)(label - path - strlen(anchor)), path);
    if (length < 0 || length >= PATH_MAX) return false;
    if (*web) return true;
    char *macos = strrchr(path, '/');
    *macos = '\0';
    *strrchr(path, '/') = '\0';
    if (strlen(path) + sizeof "/Resources/config-path" > sizeof path) return false;
    strcat(path, "/Resources/config-path");
    FILE *binding = fopen(path, "rb");
    if (!binding) return false;
    size_t bytes = fread(config, 1, PATH_MAX, binding);
    bool ok = !ferror(binding) && bytes > 1 && bytes < PATH_MAX
        && config[bytes - 1] == '\n' && !memchr(config, '\0', bytes);
    fclose(binding);
    if (!ok) return false;
    config[bytes - 1] = '\0';
    return absolute(config) && clean(config);
}

static bool agent_arguments(int argc, char **args, const char *config) {
    if ((argc != 8 && argc != 10) || strcmp(args[0], "start")
        || strcmp(args[1], "--foreground") || strcmp(args[2], "--config")
        || strcmp(args[3], config)) return false;
    if (argc == 10) {
        if (strcmp(args[4], "--env-file") || !absolute(args[5])) return false;
        args += 2;
    }
    return !strcmp(args[4], "--expected-background-snapshot") && proof(args[5])
        && !strcmp(args[6], "--expected-managed-runtime-launch") && proof(args[7]);
}

static bool web_arguments(int argc, char **args) {
    if ((argc != 8 && argc != 10) || strcmp(args[0], "web") || strcmp(args[1], "run")
        || strcmp(args[2], "--host") || !*args[3] || *args[3] == '-'
        || strchr(args[3], ' ') || strlen(args[3]) > 255 || strcmp(args[4], "--port")
        || *args[5] < '1' || *args[5] > '9' || strlen(args[5]) > 5
        || args[5][strspn(args[5], "0123456789")] || atoi(args[5]) > 65535
        || strcmp(args[6], "--theme")) return false;
    if (strcmp(args[7], "evergreen") && strcmp(args[7], "ocean")
        && strcmp(args[7], "plum") && strcmp(args[7], "terracotta")) return false;
    return argc == 8 || (!strcmp(args[8], "--name") && *args[9]);
}

static bool worker_arguments(int argc, char **argv) {
    bool web;
    char config[PATH_MAX], runtime_prefix[PATH_MAX];
    if (argc < 3 || strcmp(argv[1], ENV_PATH) || strcmp(argv[2], "-i")
        || !read_identity(&web, config, runtime_prefix)) return false;
    for (int i = 3; i < argc; ++i) if (!clean(argv[i])) return false;
    bool have_marker = false, have_path = false;
    const char *previous = NULL;
    size_t previous_length = 0;
    int index = 3;
    for (; index < argc && argv[index][0] != '/'; ++index) {
        const char *entry = argv[index], *equals = strchr(entry, '=');
        if (!equals) return false;
        size_t length = (size_t)(equals - entry);
        if (!allowed_name(entry, length, web)) return false;
        if (previous) {
            size_t shortest = length < previous_length ? length : previous_length;
            int order = strncmp(previous, entry, shortest);
            if (order > 0 || (order == 0 && previous_length >= length)) return false;
        }
        previous = entry;
        previous_length = length;
        if (name_is(entry, length, "PATH")) have_path = equals[1] != '\0';
        if (name_is(entry, length, web ? WEB_MARKER : AGENT_MARKER)) {
            have_marker = !strcmp(equals + 1, "1");
        }
    }
    if (!have_marker || !have_path || argc - index < 2) return false;
    const char *node = argv[index++], *cli = argv[index++];
    /* env treats any operand containing '=' as an assignment, not a program. */
    if (strchr(node, '=') || strchr(cli, '=') || !absolute(node) || !ends_with(node, "/node") || !absolute(cli)
        || strncmp(cli, runtime_prefix, strlen(runtime_prefix))
        || !ends_with(cli, "/node_modules/@mono-agent/app/dist/cli.js")) return false;
    return web ? web_arguments(argc - index, argv + index)
        : agent_arguments(argc - index, argv + index, config);
}

static void empty_handler(int signal_number) { (void)signal_number; }

static int launch(char **args) {
    const int signals[] = { SIGTERM, SIGINT, SIGHUP, SIGCHLD };
    sigset_t watched, child_mask;
    sigemptyset(&watched);
    for (size_t i = 0; i < sizeof signals / sizeof *signals; ++i) sigaddset(&watched, signals[i]);
    if (sigprocmask(SIG_BLOCK, &watched, &child_mask)) return errno;
    struct sigaction action = { .sa_handler = empty_handler, .sa_flags = SA_NOCLDSTOP };
    sigemptyset(&action.sa_mask);
    for (size_t i = 0; i < sizeof signals / sizeof *signals; ++i) {
        if (sigaction(signals[i], &action, NULL)) return errno;
        sigdelset(&child_mask, signals[i]);
    }
    posix_spawnattr_t attrs;
    int error = posix_spawnattr_init(&attrs);
    if (error) return error;
    if (!(error = posix_spawnattr_setsigmask(&attrs, &child_mask))
        && !(error = posix_spawnattr_setsigdefault(&attrs, &watched))) {
        error = posix_spawnattr_setflags(&attrs, POSIX_SPAWN_SETSIGDEF | POSIX_SPAWN_SETSIGMASK);
    }
    pid_t child;
    char * const empty_env[] = { NULL };
    if (!error) error = posix_spawn(&child, ENV_PATH, NULL, &attrs, args, empty_env);
    posix_spawnattr_destroy(&attrs);
    if (error) return error;
    for (;;) {
        int status;
        pid_t waited = waitpid(child, &status, WNOHANG);
        if (waited == -1) {
            if (errno == EINTR) continue;
            return errno;
        }
        if (waited == child) {
            if (WIFEXITED(status)) exit(WEXITSTATUS(status));
            if (WIFSIGNALED(status)) {
                int sig = WTERMSIG(status);
                struct sigaction reset = { .sa_handler = SIG_DFL };
                sigemptyset(&reset.sa_mask);
                sigaction(sig, &reset, NULL);
                sigset_t unblock;
                sigemptyset(&unblock);
                sigaddset(&unblock, sig);
                sigprocmask(SIG_UNBLOCK, &unblock, NULL);
                kill(getpid(), sig);
                _exit(128 + sig); /* Only reached if the OS did not deliver it. */
            }
        }
        int sig;
        if ((error = sigwait(&watched, &sig)) && error != EINTR) return error;
        // Only this loop reaps the child. Even if it just exited, no other
        // process can acquire its PID before this kill and receive the signal.
        if (!error && sig != SIGCHLD) kill(child, sig);
    }
}

int main(int argc, char **argv) {
    if (!worker_arguments(argc, argv)) {
        fputs("Mono Agent launcher: invalid managed worker definition; rerun the managed restart command.\n", stderr);
        return 64;
    }
    int error = launch(argv + 1);
    fprintf(stderr, "Mono Agent launcher: cannot supervise managed worker: %s\n", strerror(error));
    return 127;
}
