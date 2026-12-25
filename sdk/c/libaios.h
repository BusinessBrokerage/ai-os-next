#ifndef LIBAIOS_H
#define LIBAIOS_H

#include <stdbool.h>
#include <stddef.h>

#ifdef __cplusplus
extern "C" {
#endif

#define AIOS_DEFAULT_SOCKET "/run/ai-os/ai-osd.sock"

#define AIOS_METHOD_GET_STATUS      "org.aios.Engine.GetStatus"
#define AIOS_METHOD_PROBE_HARDWARE  "org.aios.Engine.ProbeHardware"
#define AIOS_METHOD_EVALUATE_INTENT "org.aios.Engine.EvaluateIntent"
#define AIOS_METHOD_YIELD_VRAM      "org.aios.Engine.YieldVramForGame"
#define AIOS_METHOD_SELECT_INFERENCE_PLAN "org.aios.Engine.SelectInferencePlan"
#define AIOS_METHOD_SYSTEM_STATUS   "org.aios.Engine.SystemStatus"
#define AIOS_METHOD_CONTROL_SERVICE "org.aios.Engine.ControlService"
#define AIOS_METHOD_LIST_CONTAINERS "org.aios.Engine.ListContainers"
#define AIOS_METHOD_SCOPED_READ_FILE "org.aios.Engine.ScopedReadFile"
#define AIOS_METHOD_SCOPED_WRITE_FILE "org.aios.Engine.ScopedWriteFile"
#define AIOS_METHOD_UPGRADE_BOOTC    "org.aios.Engine.UpgradeBootc"
#define AIOS_METHOD_INSPECT_CONTAINER "org.aios.Engine.InspectContainer"

typedef enum {
    AIOS_PRIORITY_BACKGROUND = 1,
    AIOS_PRIORITY_INTERACTIVE = 2,
    AIOS_PRIORITY_GAME_YIELD = 3
} aios_priority_t;

/* Send one newline-delimited JSON-RPC frame over socket_path into out_buf. */
int aios_rpc_call(
    const char *socket_path,
    const char *method,
    aios_priority_t priority,
    const char *params_json,
    char *out_buf,
    size_t out_buf_size
);

/* Evaluate one allowlisted IntentGate request (returns 0 on success). */
int aios_evaluate_intent(
    const char *socket_path,
    const char *verb,
    const char *target,
    bool tainted,
    bool secret_read,
    char *out_buf,
    size_t out_buf_size
);

#ifdef __cplusplus
}
#endif

#endif /* LIBAIOS_H */
