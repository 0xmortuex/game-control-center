# Microphone echo: what GCC can and cannot cause

Status: notes from reading the code (src/main/mic, src/shared/mic.ts, the Microphone page, src/main/audio, src/main/mixer). Nothing here was measured on the owner's PC. Who hears the echo, and which microphone Discord or the game uses, is not known yet; that decides which section below applies.

## How the feature is built

GCC does not process audio itself. It starts `micboost-engine.exe` (no source in the repo), talks to it over a line protocol, and shows its meters. The engine reads the chosen microphone, processes it, writes it to an output (normally "CABLE Input" of the VB-Audio Virtual Cable), and, when "Hear yourself" is on, also plays it to a second output (`monitor_name`, the headphones). Discord or the game must then pick "CABLE Output" as its microphone.

The monitor switch is not saved. GCC resets its own `monitoring` flag to false whenever the engine starts or stops (engine-manager.ts), and only the Hear yourself switch (`mic:monitor`) turns it on. So GCC never starts with it on. What the external engine does on its own at start is not visible from the repo (unverified).

The mixer (src/main/mixer) and audio hub (src/main/audio) deal with per-app volume and the soundboard; they do not capture or route the microphone. Nothing in them can loop audio. They were read only by search for monitor, cable and device words, not line by line.

## Ways GCC's own design can cause an echo

1. Hear yourself on while the call can hear it. The monitor plays the processed voice to `monitor_name`. If that device is the cable, everyone hears you twice, late. Certain, and now warned about (see below). If it is the headphones, nobody else hears it, but the headphones' leak can reach the microphone (point 5).
2. Microphone set to CABLE Output while the engine writes to CABLE Input. The engine hears itself: a feedback loop. Certain, and now warned about.
3. Latency from the engine. A processed voice arrives later than a direct one. If any second path carries the unprocessed voice to the same listener (Discord using the real mic, plus a Sonar, Voicemod or Windows "Listen to this device" path carrying the cable), the listener hears two copies a few tens of milliseconds apart, which sounds like an echo or a flanger. GCC cannot see which one Discord uses.
4. Several virtual devices at once. The PC has the SteelSeries Sonar virtual devices, Voicemod and two VB-Cable entries (one in Error state). Each can capture the same microphone and feed the same call. GCC's conflict check (shared/mic.ts, discovery.ts) only looks for other `micboost.exe` or `micboost-engine.exe` processes, not for Sonar, Voicemod or Windows "Listen to this device". The "VB-Audio Virtual Cable not found" notice only checks that some output called "CABLE Input" exists, not which cable entry is healthy.
5. Auto level with high gain. The saved settings have `auto_level` true, `max_boost` 45 and `gain` 10. Auto level raises a quiet signal, so when the headphones leak or the speakers are on, the bleed in the microphone is raised too, and the noise gate (`gate_threshold` -55 in Natural) may open on it. A high boost makes any existing echo louder. It does not create one by itself.
6. `call_safe` is false. The meaning of this engine switch is not documented in the repo (the comment in shared/mic.ts says it is not in the engine's argument list), so whether it reduces a loop is unknown.
7. Game or Discord output reaching the microphone. If the monitor device (headphones) is also the device the game or Discord plays to, that is normal; if the monitor is a speaker, the sound of the game reaches the microphone and is processed and sent. GCC cannot know where the game outputs.

## What GCC can detect from data it already has

| Check | Certain? | Done |
| --- | --- | --- |
| Input is "CABLE Output" and output is "CABLE Input" | yes, a loop by construction | warning added |
| Hear yourself is on and `monitor_name` is a cable | yes | warning added |
| Monitor target equals the microphone | cannot happen: a microphone and a playback device have different names | not added |
| Hear yourself on with a monitor that is a speaker, not headphones | no: the device name does not say what it is | not added |
| Sonar, Voicemod or Windows "Listen to this device" present | the processes could be listed, but whether they feed the call is unknown | not added |
| Which microphone Discord or the game uses | not visible to GCC | not possible |

The two certain checks are `micEchoWarnings` in src/shared/mic.ts, shown as warning notices at the top of the microphone panel next to the existing conflict and cable notices. They read only the saved device names and the live monitoring flag, and are covered by tests in tests/mic-settings.test.ts.

## Checklist for the owner

1. Say who hears the echo: you in your headphones, your friends in Discord, or someone hearing the game.
2. In GCC, Microphone panel: turn "Hear yourself" off, then ask a friend if the echo is gone. If it is, the monitor was the cause; keep it off in calls.
3. Check that "Headphones for Hear yourself" is your headphones, not CABLE Input, and that Microphone is your real microphone, not CABLE Output. GCC warns if either is wrong.
4. In Discord, Voice settings: Input Device must be "CABLE Output" (not the real microphone, not Sonar, not Voicemod).5. In Windows Sound settings, Recording tab: open your real microphone, Listen tab, make sure "Listen to this device" is off (also for the Sonar and cable entries).
6. Close Sonar and Voicemod (or set their microphone to "off"), then test again. If the echo goes, they were a second path.
7. Lower the boost: try preset Natural with auto level off, or `max_boost` near 20, and keep headphones from leaking into the microphone. If the echo is less, the boost was amplifying bleed.
8. In the game, make sure its voice chat uses the same device as Discord, or is off.
9. Remove the VB-Cable entry in Error state in Windows (Device Manager) if you have two.
