import QtQuick
import QtQuick.Effects
import Quickshell
import Quickshell.Wayland
import Quickshell.Io

// AI-OS v2.5 stateless Morphogenic A2UI HUD overlay (Intel iGPU, 0 MB dGPU VRAM).
// Primary feed: `ai-ctl hud-watch` via Quickshell.Io.Process + SplitParser for
// event-driven NDJSON updates. Fallback: `ai-ctl hud-state` timer with
// exponential backoff (2000ms -> 5000ms -> 15000ms).
PanelWindow {
    id: root

    property bool gamingYieldActive: false
    property int taintMask: 0
    property real elapsedSeconds: 0.0

    // Extended schema fields
    property uint schemaVersion: 1
    property ulong seq: 0
    property ulong lastSeq: 0
    property string activeProfile: "unknown"
    property bool acOnline: true
    property string a2uiSceneType: "idle"
    property int a2uiSceneTransitionMs: 300
    property string a2uiSceneData: "{}"

    // Qubo metrics
    property real quboEnergy: 0.0
    property uint quboIterations: 0
    property ulong quboSolveTimeUs: 0
    property bool quboConverged: false

    // Taint details (JSON string)
    property string taintDetailsJson: "[]"

    // Exponential backoff state for polling fallback
    property int retryInterval: 2000
    property int consecutiveFailures: 0

    visible: !root.gamingYieldActive
    color: "transparent"

    anchors {
        top: true
        bottom: true
        left: true
        right: true
    }

    // Nested click-through mask: only interactive controls capture pointer events.
    mask: Region {
        item: interactiveCard
    }

    // 4px-inset blur region avoids wl_region rounded-corner aliasing.
    BackgroundEffect.blurRegion: Region {
        x: membraneCard.x + 4
        y: membraneCard.y + 4
        width: Math.max(0, membraneCard.width - 8)
        height: Math.max(0, membraneCard.height - 8)
    }

    // ── Primary feed: `ai-ctl hud-watch` via SplitParser (NDJSON stream) ──
    Process {
        id: hudWatchProcess
        program: "ai-ctl"
        arguments: ["hud-watch"]
        onFinished: {
            // Stream exited: fall back to polling hud-state timer.
            console.debug("hud-watch stream exited (code=" + exitCode + "), falling back to polling");
            root.handleWatchFailure();
        }
        onReadyReadStandardOutput: {
            var data = hudWatchProcess.readAllStandardOutput();
            var lines = data.split("\n");
            for (var i = 0; i < lines.length; i++) {
                var line = lines[i].trim();
                if (line.length === 0) continue;
                root.applyHudStateLine(line);
            }
        }
    }

    // ── Fallback timer: `ai-ctl hud-state` polling ──
    Timer {
        id: hudStateTimer
        interval: root.retryInterval
        running: true
        repeat: true
        triggeredOnStart: true
        onTriggered: {
            // No overlapping processes: never spawn if one is already running.
            if (!hudStateProcess.running) {
                hudStateProcess.start();
            }
        }
    }

    Process {
        id: hudStateProcess
        program: "ai-ctl"
        arguments: ["hud-state"]
        onFinished: {
            if (exitCode === 0 && output) {
                root.applyHudStateLine(output.trim());
            } else {
                root.handlePollFailure();
            }
        }
    }

    function applyHudStateLine(line) {
        try {
            var state = JSON.parse(line);
            // Schema validation
            if (state.schemaVersion !== 1) {
                console.warn("HudState schemaVersion mismatch: " + state.schemaVersion + ", expected 1");
                root.handleWatchFailure();
                return;
            }
            // Sequence validation: ignore stale/out-of-order payloads
            if (state.seq !== undefined && state.seq <= root.lastSeq) {
                console.debug("Stale HudState seq " + state.seq + " <= " + root.lastSeq + ", skipping");
                root.handleWatchSuccess();
                return;
            }
            root.lastSeq = state.seq;
            root.gamingYieldActive = state.gamingYieldActive === true;
            root.taintMask = state.taintMask ?? 0;
            root.elapsedSeconds = state.elapsedSeconds ?? 0.0;
            root.activeProfile = state.activeProfile ?? "unknown";
            root.acOnline = state.acOnline !== false;
            root.a2uiSceneType = state.a2uiScene?.sceneType ?? "idle";
            root.a2uiSceneTransitionMs = state.a2uiScene?.transitionMs ?? 300;
            root.a2uiSceneData = state.a2uiScene?.sceneData ?? "{}";
            root.quboEnergy = state.quboMetrics?.energy ?? 0.0;
            root.quboIterations = state.quboMetrics?.iterations ?? 0;
            root.quboSolveTimeUs = state.quboMetrics?.solveTimeUs ?? 0;
            root.quboConverged = state.quboMetrics?.converged ?? false;
            root.taintDetailsJson = JSON.stringify(state.taintDetails ?? []);
            root.handleWatchSuccess();
        } catch (e) {
            console.warn("HudState JSON parse error: " + e);
            root.handlePollFailure();
        }
    }

    function handleWatchSuccess() {
        root.consecutiveFailures = 0;
        root.retryInterval = 2000;
        hudStateTimer.interval = 2000;
    }

    function handleWatchFailure() {
        // Stream disconnected: fall back to polling with exponential backoff.
        root.handlePollFailure();
    }

    function handlePollSuccess() {
        root.consecutiveFailures = 0;
        root.retryInterval = 2000;
        hudStateTimer.interval = 2000;
    }

    function handlePollFailure() {
        root.consecutiveFailures++;
        // Exponential backoff: 2000ms -> 5000ms -> 15000ms
        if (root.consecutiveFailures === 1) {
            root.retryInterval = 5000;
        } else if (root.consecutiveFailures >= 2) {
            root.retryInterval = 15000;
        }
        hudStateTimer.interval = root.retryInterval;
    }

    FrameAnimation {
        running: !root.gamingYieldActive
        onTriggered: root.elapsedSeconds += frameTime
    }

    WlrLayershell {
        layer: WlrLayer.Overlay
        exclusionMode: ExclusionMode.Ignore
        keyboardFocus: WlrKeyboardFocus.None
    }

    Item {
        id: membraneCard
        width: 320
        height: 64
        anchors.top: parent.top
        anchors.right: parent.right
        anchors.margins: 16

        ShaderEffect {
            anchors.fill: parent
            property real uTime: root.elapsedSeconds
            property real uTaintMask: root.taintMask
            property vector2d uResolution: Qt.vector2d(width, height)
            property real uQuboEnergy: root.quboEnergy
            property uint uQuboIterations: root.quboIterations
            property real uSceneTransitionMs: root.a2uiSceneTransitionMs
            fragmentShader: "shaders/morphogenic_membrane.frag.qsb"
        }

        Item {
            id: interactiveCard
            anchors.fill: parent
        }
    }
}
