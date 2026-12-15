import { BasicMIDI } from "spessasynth_core";
import { GM_INSTRUMENTS, SAMPLE_RATE } from "../js/constants.js";
import { parseYamahaSty } from "../js/styParser.js";
import { renderClipOffline } from "../js/renderer.js";
import { convertStyle, inspectStyle } from "./converter.js";

const sf2 = document.getElementById("sf2");
const sty = document.getElementById("sty");
const channels = document.getElementById("channels");
const section = document.getElementById("section");
const play = document.getElementById("play");
const stop = document.getElementById("stop");
const download = document.getElementById("download");
const status = document.getElementById("status");
let style = null;
let audio = null;
let source = null;
let busy = false;
let loadId = 0;

function stopPreview() {
  if (source) {
    source.stop();
    source.disconnect();
    source = null;
  }
  stop.disabled = true;
}

function selectedChannels() {
  return new Set([...channels.querySelectorAll("input:checked")].map(input => Number(input.value)));
}

function updateControls() {
  const ready = !!style && !!sf2.files[0] && selectedChannels().size > 0 && !busy;
  play.disabled = !ready;
  download.disabled = !ready;
  section.disabled = !style || busy;
  sty.disabled = busy;
  sf2.disabled = busy;
  for (const input of channels.querySelectorAll("input")) input.disabled = busy;
}

function fail(error) {
  status.textContent = `Error: ${error.message}`;
}

sty.addEventListener("change", async () => {
  const id = ++loadId;
  stopPreview();
  style = null;
  channels.textContent = "Reading style...";
  section.replaceChildren();
  updateControls();
  if (!sty.files[0]) {
    channels.textContent = "Select a style to see its active channels.";
    return;
  }
  try {
    const parsed = parseYamahaSty(await sty.files[0].arrayBuffer());
    if (id !== loadId) return;
    const midi = BasicMIDI.fromArrayBuffer(parsed.standardMidiBuffer);
    const info = inspectStyle(midi, parsed.channelRules);
    style = { midi, rules: parsed.channelRules, name: sty.files[0].name };
    channels.replaceChildren();
    for (const item of info.channels) {
      const label = document.createElement("label");
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.value = item.channel;
      checkbox.checked = true;
      label.append(checkbox, ` Ch ${item.channel + 1}: ${item.role === "drums" ? "Drums" : GM_INSTRUMENTS[item.program] || "Piano"} (${item.role})`);
      channels.append(label);
    }
    for (const item of info.sections) section.add(new Option(`${item.part} (${item.name})`, item.part));
    status.textContent = `Loaded ${style.name}. Select channels and preview a section before creating the ZIP.`;
  } catch (error) {
    if (id !== loadId) return;
    channels.textContent = "Could not read the style.";
    fail(error);
  }
  updateControls();
});

channels.addEventListener("change", () => { stopPreview(); updateControls(); });
sf2.addEventListener("change", () => { stopPreview(); updateControls(); });
section.addEventListener("change", stopPreview);
stop.addEventListener("click", stopPreview);

play.addEventListener("click", async () => {
  stopPreview();
  busy = true;
  updateControls();
  try {
    const result = convertStyle(style.midi, style.rules, selectedChannels());
    const chosen = result.sections.find(item => item.name === section.value);
    const tempoEvent = chosen.midi.tracks[0].events.find(event => event.statusByte === 0x51);
    const micro = (tempoEvent.data[0] << 16) | (tempoEvent.data[1] << 8) | tempoEvent.data[2];
    if (!micro) throw new Error("Invalid MIDI tempo.");
    const samples = Math.ceil(chosen.length / style.midi.timeDivision * micro / 1000000 * SAMPLE_RATE);
    status.textContent = `Rendering ${chosen.name} preview...`;
    await new Promise(resolve => setTimeout(resolve, 0));
    const wav = await renderClipOffline(await sf2.files[0].arrayBuffer(), chosen.midi, samples);
    audio ||= new AudioContext({ sampleRate: SAMPLE_RATE });
    await audio.resume();
    const buffer = await audio.decodeAudioData(wav.slice(0));
    source = audio.createBufferSource();
    source.buffer = buffer;
    source.loop = true;
    source.connect(audio.destination);
    source.start();
    stop.disabled = false;
    status.textContent = `Playing ${chosen.name}. Preview uses the selected SoundFont.`;
  } catch (error) {
    fail(error);
  } finally {
    busy = false;
    updateControls();
  }
});

download.addEventListener("click", async () => {
  stopPreview();
  busy = true;
  updateControls();
  try {
    const result = convertStyle(style.midi, style.rules, selectedChannels());
    const name = style.name.replace(/\.[^.]+$/, "").replace(/[^a-zA-Z0-9 _-]/g, "_").trim() || "Style";
    const zip = new JSZip();
    zip.file(`USER_STYLE/Yamaha/${name}.KST`, result.midi.writeMIDI());
    const blob = await zip.generateAsync({ type: "blob" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `${name}.zip`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    status.textContent = `Created USER_STYLE/Yamaha/${name}.KST. Import the ZIP in Jamin.`;
  } catch (error) {
    fail(error);
  } finally {
    busy = false;
    updateControls();
  }
});
