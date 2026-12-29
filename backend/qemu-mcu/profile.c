/* SPDX-License-Identifier: GPL-2.0-or-later */
#include "sm.h"
#include "qemu/main-loop.h"
#include "qapi/qmp/qjson.h"
#include "qapi/qmp/qstring.h"

bool sm_profiling;
SmCost sm_cost[SM_METRICS];
int64_t sm_resume_stamp;

static void main_loop_time(Notifier *notifier, void *opaque)
{
    static int64_t start;
    MainLoopPoll *poll = opaque;
    if (poll->state == MAIN_LOOP_POLL_FILL) {
        start = get_clock();
    } else {
        sm_elapsed(SM_POLL, start);
    }
}

void sm_profile_init(void)
{
    static Notifier monitor = { .notify = main_loop_time };
    sm_profiling = !g_strcmp0(g_getenv("SIMMASTER_QEMU_PROFILE"), "1");
    if (sm_profiling) {
        main_loop_poll_add_notifier(&monitor);
    }
}

void sm_profile_report(void)
{
    static const char *const names[] = {
        "poll", "awaitInput", "recv", "send", "fd", "pause", "resume",
        "exec", "idle", "hlt", "rx", "tim", "mmio", "rewind",
        "dwtFast", "dwtSlow", "systickReload", "systickValue", "icsr", "wake",
        "clockUnwind"
    };
    static int64_t last;
    G_STATIC_ASSERT(ARRAY_SIZE(names) == SM_METRICS);
    if (sm.tick % 1000) {
        return;
    }
    int64_t raw = icount_get_raw();
    g_autoptr(GString) out = g_string_new("SIMMASTER_QEMU_PROFILE {");
    g_string_append_printf(out, "\"tick\":%" PRId64 ",\"instructions\":%" PRId64,
                           sm.tick, raw - last);
    last = raw;
    for (unsigned i = 0; i < SM_METRICS; ++i) {
        SmCost *c = &sm_cost[i];
        g_string_append_printf(out, ",\"%s\":[%" PRIu64 ",%" PRIu64 "]",
                               names[i], c->calls, c->ns);
        *c = (SmCost) { 0 };
    }
    SM_FOR_EACH_DEVICE(d) {
        if (d->reads || d->writes || d->assertions) {
            g_autofree char *key = g_strconcat("io.", d->name, NULL);
            g_autoptr(QString) name = qstring_from_str(key);
            g_autoptr(GString) encoded = qobject_to_json(QOBJECT(name));
            g_string_append_printf(out, ",%s:[%u,%u,%u]", encoded->str,
                                   d->reads, d->writes, d->assertions);
            d->reads = d->writes = d->assertions = 0;
        }
    }
    fprintf(stderr, "%s}\n", out->str);
}
