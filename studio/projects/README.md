# `projects/` ΓÇö Declarative Manifests & Project Metadata

Two directories currently live here and serve distinct purposes:

| Directory | Contents | Purpose |
| :--- | :--- | :--- |
| `projects/default/` | `layers.manifest.json` | Active **OS image layers manifest** consumed by `server.js` (`Before Boot`) to preview the `bootc` Containerfile and track upstream layer refs. |
| `projects/ai-os-next/` | `project.json`, `tasks/` | **Next-phase engine roadmap metadata** (`P2-01`ΓÇô`P2-04`: multi-CaMeL Blackboard, `quantum_ising.rs`, `MorphogenicShell.qml` v2, fragment shader CI check). Kept separate from `tasks/queue.json` (`L-01`ΓÇô`L-130`). |

Do not merge or delete `projects/default/layers.manifest.json` without updating `server.js` and OS build scripts first.
