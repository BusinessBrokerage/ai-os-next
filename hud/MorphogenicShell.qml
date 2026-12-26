import QtQuick
import QtQuick.Effects
import Quickshell
import Quickshell.Wayland
import Quickshell.Io

// AI-OS v2.5 stateless Morphogenic A2UI HUD overlay (Intel iGPU, 0 MB dGPU VRAM).
// Reads live state from `ai-ctl hud-state` via Quickshell.Io.Process, falling
// back to idle ferrofluid defaults when ai-osd is restarting.
PanelWindow {
    id: root

    property bool gamingYieldActive: false
    property int taintMask: 0
    property real elapsedSeconds: 0.0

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

    // Poll ai-ctl hud-state for live daemon state (non-blocking, graceful fallback).
    Process {
        id: hudStateProcess
        program: "ai-ctl"
        arguments: ["hud-state"]
        onFinished: {
            if (exitCode === 0 && output) {
                try {
                    var state = JSON.parse(output);
                    root.gamingYieldActive = state.gamingYieldActive === true;
                    root.taintMask = state.taintMask ?? 0;
                    root.elapsedSeconds = state.elapsedSeconds ?? 0.0;
                } catch (e) {
                    // Malformed JSON — keep idle defaults.
                }
            }
        }
    }

    // Poll every 2 seconds; on first load, schedule immediately.
    Timer {
        interval: 2000
        running: true
        repeat: true
        triggeredOnStart: true
        onTriggered: hudStateProcess.start()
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
            fragmentShader: "shaders/morphogenic_membrane.frag.qsb"
        }

        Item {
            id: interactiveCard
            anchors.fill: parent
        }
    }
}
