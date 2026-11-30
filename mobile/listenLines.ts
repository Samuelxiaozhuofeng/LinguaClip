// A record's lines for phone intensive listening: sorted lines, sections, lookups, section stops, native cues.
import { useMemo } from 'react';
import type { VideoRecord } from '../types';
import { parseSRT } from '../utils/srtParser';
import { buildSections, sectionLengthOf } from '../utils/sections';
import { buildSectionStops } from './listenBoundaries';

export function useListenLines(record: VideoRecord) {
  const lines = useMemo(() => [...parseSRT(record.subtitleText)].sort((a, b) => a.startTime - b.startTime), [record.subtitleText]);
  const sections = useMemo(() => buildSections(lines, sectionLengthOf(record)), [lines]); // eslint-disable-line react-hooks/exhaustive-deps
  const sectionOf = useMemo(() => new Map(sections.flatMap((s, i) => s.subtitles.map(l => [l.id, i] as const))), [sections]);
  const indexOf = useMemo(() => new Map(lines.map((l, i) => [l.id, i])), [lines]);
  const stopsSec = useMemo(() => buildSectionStops(sections), [sections]);
  const cues = useMemo(
    () => lines.map(l => ({ id: l.id, startMs: Math.round(l.startTime * 1000), endMs: Math.round(l.endTime * 1000), text: l.text })),
    [lines],
  );
  return { lines, sections, sectionOf, indexOf, stopsSec, cues };
}
