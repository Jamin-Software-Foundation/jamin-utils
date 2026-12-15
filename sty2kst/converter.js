import { BasicMIDI, MIDIMessage, MIDITrack } from "spessasynth_core";
import { SECTION_MAP } from "../js/constants.js";

const sectionNames = new Map(Object.entries(SECTION_MAP).map(([name, part]) => [name.toLowerCase(), part]));
const encoder = new TextEncoder();
const decoder = new TextDecoder("ascii");
const chordChannels = [2, 3, 5, 6, 7, 10, 11, 0, 1, 12, 13, 14, 15];

function message(ticks, status, data) {
  return new MIDIMessage(ticks, status, Uint8Array.from(data));
}

function makeMidi(tpq, events) {
  const midi = new BasicMIDI();
  midi.format = 0;
  midi.timeDivision = tpq;
  const track = new MIDITrack();
  track.events = events;
  midi.tracks = [track];
  midi.flush();
  return midi;
}

export function inspectStyle(midi, rules) {
  if (!midi.timeDivision || midi.timeDivision & 0x8000) throw new Error("SMPTE timing is not supported.");
  const events = midi.tracks.flatMap(track => track.events).sort((a, b) => a.ticks - b.ticks);
  const channels = new Map();
  const markers = [];
  for (const event of events) {
    if (event.statusByte === 0x58 && (event.data[0] !== 4 || event.data[1] !== 2)) {
      throw new Error("Jamin MIDI styles currently require a 4/4 time signature.");
    }
    if (event.statusByte === 0x06) {
      const name = decoder.decode(event.data).replace(/\0/g, "").trim();
      markers.push({ tick: event.ticks, name, part: sectionNames.get(name.toLowerCase()) });
    }
    const type = event.statusByte & 0xf0;
    const ch = event.statusByte & 15;
    if (type === 0x90 && event.data[1] > 0) {
      if (!channels.has(ch)) channels.set(ch, { channel: ch, program: null });
    }
  }
  for (const event of events) {
    const ch = event.statusByte & 15;
    if ((event.statusByte & 0xf0) === 0xc0 && channels.has(ch) && channels.get(ch).program === null) {
      channels.get(ch).program = event.data[0];
    }
  }
  const lastTick = events.reduce((max, event) => Math.max(max, event.ticks), 0);
  const bar = midi.timeDivision * 4;
  const sections = markers.flatMap((marker, index) => {
    if (!marker.part) return [];
    const end = markers[index + 1]?.tick ?? marker.tick + Math.ceil(Math.max(bar, lastTick - marker.tick) / bar) * bar;
    if (end <= marker.tick) return [];
    return [{ ...marker, end }];
  });
  if (!sections.length) throw new Error("No supported Yamaha section markers were found.");
  if (new Set(sections.map(section => section.part)).size !== sections.length) {
    throw new Error("This style maps multiple sections to the same Ketron part.");
  }
  for (const info of channels.values()) {
    const dest = rules[info.channel]?.destChannel ?? info.channel;
    info.role = dest === 8 || dest === 9 || info.channel === 8 || info.channel === 9
      ? "drums" : dest === 10 ? "bass" : "chords";
  }
  return { events, channels: [...channels.values()], sections };
}

export function convertStyle(midi, rules, selectedChannels) {
  const inspected = inspectStyle(midi, rules);
  const selected = inspected.channels.filter(info => selectedChannels.has(info.channel));
  if (!selected.length) throw new Error("Select at least one active MIDI channel.");
  const roles = new Map(selected.map(info => [info.channel, info.role]));
  const slots = [...chordChannels];
  const mapping = new Map();
  for (const info of selected) {
    const target = info.role === "drums" ? 9 : info.role === "bass" ? 4 : slots.shift();
    if (target === undefined) throw new Error(`Too many ${info.role} channels for Jamin. Deselect a channel.`);
    mapping.set(info.channel, target);
  }

  const output = [];
  const previewSections = [];
  const firstTempo = inspected.events.find(event => event.statusByte === 0x51);
  const tempoData = firstTempo?.data ?? [0x07, 0xa1, 0x20];
  let cursor = 0;
  const convertedNote = (source, note) => {
    if (roles.get(source) === "drums") return note;
    const root = rules[source]?.sourceRoot || 0;
    const shift = root > 6 ? 12 - root : -root;
    return Math.max(0, Math.min(127, note + shift));
  };

  let noteCount = 0;
  for (const section of inspected.sections) {
    const bar = midi.timeDivision * 4;
    const length = Math.ceil((section.end - section.tick) / bar) * bar;
    const local = [message(0, 0x51, tempoData), message(0, 0x06, encoder.encode(`${section.part}_MAJ`))];
    const state = new Map();
    for (const info of selected) state.set(`${info.channel}:program`, message(0, 0xc0 | mapping.get(info.channel), [0]));

    for (const event of inspected.events) {
      if (event.ticks > section.tick) break;
      const type = event.statusByte & 0xf0;
      const source = event.statusByte & 15;
      if (!mapping.has(source)) continue;
      if (type === 0xc0 || (type === 0xb0 && event.data[0] !== 0 && event.data[0] !== 32)) {
        const key = type === 0xc0 ? `${source}:program` : `${source}:cc${event.data[0]}`;
        state.set(key, message(0, type | mapping.get(source), event.data));
      }
    }
    local.push(...state.values());

    const held = new Map();
    for (const event of inspected.events) {
      if (event.ticks < section.tick || event.ticks > section.end) continue;
      const type = event.statusByte & 0xf0;
      const source = event.statusByte & 15;
      if (!mapping.has(source) || ![0x80, 0x90, 0xb0, 0xe0].includes(type)) continue;
      if (type === 0xb0 && (event.data[0] === 0 || event.data[0] === 32)) continue;
      if (event.ticks === section.tick && type === 0xb0) continue;
      const key = `${source}:${event.data[0]}`;
      const release = type === 0x80 || (type === 0x90 && event.data[1] === 0);
      if (event.ticks === section.end && (!release || !held.get(key))) continue;
      if (type === 0x90 && event.data[1] > 0) held.set(key, (held.get(key) || 0) + 1);
      if (type === 0x90 && event.data[1] > 0) noteCount++;
      if (release && held.get(key)) held.set(key, held.get(key) - 1);
      const data = Uint8Array.from(event.data);
      if (type === 0x80 || type === 0x90) data[0] = convertedNote(source, data[0]);
      local.push(message(event.ticks - section.tick, type | mapping.get(source), data));
    }
    for (const [key, count] of held) {
      const [source, note] = key.split(":").map(Number);
      for (let i = 0; i < count; i++) {
        local.push(message(length, 0x80 | mapping.get(source), [convertedNote(source, note), 0]));
      }
    }
    local.push(message(length, 0xb0 | mapping.get(selected[0].channel), [50, 0]));
    local.sort((a, b) => a.ticks - b.ticks);
    previewSections.push({ name: section.part, length, midi: makeMidi(midi.timeDivision, local) });
    output.push(...local.map(event => message(cursor + event.ticks, event.statusByte, event.data)));
    cursor += length;
  }
  if (!noteCount) throw new Error("The selected channels have no notes in supported sections.");
  output.sort((a, b) => a.ticks - b.ticks);
  return { midi: makeMidi(midi.timeDivision, output), sections: previewSections, mapping };
}
