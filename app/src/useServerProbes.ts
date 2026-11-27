import { useRef, useState } from 'react';
import { backend, type ProbeResult, type ProbeUpdate, type Source } from './api';

export interface ProbeRun {
  running: boolean;
  names: ReadonlyMap<string, string>;
  sources: ReadonlySet<string>;
  active: ReadonlySet<string>;
  results: Record<string, ProbeResult>;
  errors: ReadonlyMap<string, string>;
}

export function useServerProbes(save: (results: Record<string, ProbeResult>) => void) {
  const [run, setRun] = useState<ProbeRun | null>(null);
  const busy = useRef(false);

  async function check(sources: Source[]) {
    if (busy.current) return;
    const targets = sources.filter((source) => source.servers.some((server) => !server.problem));
    if (!targets.length) return;
    busy.current = true;
    const names = new Map(targets.flatMap((source) =>
      source.servers.filter((server) => !server.problem).map((server) => [server.key, server.name] as const)));
    const sourceIds = new Set(targets.map((source) => source.id));
    const active = new Set<string>();
    const results: Record<string, ProbeResult> = {};
    const errors = new Map<string, string>();

    // Несколько десятков почти одновременных сообщений дают один кадр интерфейса.
    let frame = 0;
    function publish(running: boolean) {
      frame = 0;
      setRun({ running, names, sources: sourceIds, active: new Set(active), results: { ...results }, errors: new Map(errors) });
    }
    function schedule() {
      if (!frame) frame = requestAnimationFrame(() => publish(true));
    }
    function finish(result: ProbeResult) {
      if (!names.has(result.key)) return;
      active.delete(result.key);
      results[result.key] = result;
    }

    async function checkSource(source: Source) {
      let settled = false;
      const progress = (event: ProbeUpdate) => {
        if (settled) return;
        if (event.type === 'finished') finish(event.result);
        else if (names.has(event.key) && !results[event.key]) active.add(event.key);
        schedule();
      };
      try {
        const final = await backend.probeSource(source.id, progress);
        final.forEach(finish);
      } catch (error) {
        errors.set(source.id, source.name + ' — ' + String(error));
      } finally {
        settled = true;
        for (const server of source.servers) active.delete(server.key);
        schedule();
      }
    }

    let nextSource = 0;
    async function worker() {
      while (nextSource < targets.length) await checkSource(targets[nextSource++]);
    }
    publish(true);
    try {
      await Promise.all(Array.from({ length: Math.min(2, targets.length) }, worker));
    } finally {
      cancelAnimationFrame(frame);
      busy.current = false;
      publish(false);
      // Резерв и сортировка получают законченный снимок. Строки не прыгают под курсором.
      save(results);
    }
  }

  return { run, check };
}
