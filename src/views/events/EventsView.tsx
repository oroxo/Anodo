import { useMemo, useState } from 'react';
import { Download, Search } from 'lucide-react';
import type { EventCategory, EventLevel, ServerEvent } from '../../types/index.ts';
import { downloadTextFile, formatDateTime } from '../../utils/format.ts';
import { useI18n } from '../../i18n/I18nContext.tsx';
import type { TranslationDict } from '../../i18n/translations.ts';

interface EventsViewProps {
  events: ServerEvent[];
}

function levelInfo(level: EventLevel, dict: TranslationDict): { label: string; color: string } {
  switch (level) {
    case 'critical':
      return { label: dict.levels.critical, color: 'text-[#F87171]' };
    case 'error':
      return { label: dict.levels.error, color: 'text-[#FB7185]' };
    case 'warning':
      return { label: dict.levels.warning, color: 'text-[#FBBF24]' };
    default:
      return { label: dict.levels.info, color: 'text-[#5EEAD4]' };
  }
}

export function EventsView({ events }: EventsViewProps) {
  const { dict, locale } = useI18n();
  const [level, setLevel] = useState<'all' | EventLevel>('all');
  const [category, setCategory] = useState<'all' | EventCategory>('all');
  const [search, setSearch] = useState('');

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return events.filter((evt) => {
      if (level !== 'all' && evt.level !== level) return false;
      if (category !== 'all' && evt.category !== category) return false;
      if (q) {
        return (
          evt.action.toLowerCase().includes(q) ||
          evt.detail.toLowerCase().includes(q) ||
          evt.actor.toLowerCase().includes(q) ||
          evt.category.toLowerCase().includes(q)
        );
      }
      return true;
    });
  }, [events, level, category, search]);

  function exportCsv() {
    const headers = dict.events.csvHeaders;
    const escape = (val: string) => `"${val.replace(/"/g, '""')}"`;
    const rows = filtered.map((e) =>
      [e.timestamp, e.level, e.category, e.actor, e.actorRole, e.action, e.detail]
        .map(escape)
        .join(',')
    );
    downloadTextFile(
      `${dict.events.csvFilenamePrefix}-${new Date().toISOString().slice(0, 10)}.csv`,
      [headers.join(','), ...rows].join('\n'),
      'text/csv;charset=utf-8'
    );
  }

  function exportJson() {
    downloadTextFile(
      `${dict.events.csvFilenamePrefix}-${new Date().toISOString().slice(0, 10)}.json`,
      JSON.stringify(filtered, null, 2),
      'application/json'
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-lg font-semibold text-white">{dict.events.title}</h2>
          <p className="text-sm text-[#8A96A8] mt-0.5">{dict.events.subtitle}</p>
        </div>

        <div className="flex items-center gap-2">
          <button
            onClick={exportCsv}
            disabled={filtered.length === 0}
            className="flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-lg border border-slate-700/70 text-[#CBD5E1] hover:text-white disabled:opacity-40 transition-colors whitespace-nowrap"
          >
            <Download className="w-3.5 h-3.5" />
            {dict.events.exportCsv}
          </button>
          <button
            onClick={exportJson}
            disabled={filtered.length === 0}
            className="flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-lg border border-slate-700/70 text-[#CBD5E1] hover:text-white disabled:opacity-40 transition-colors whitespace-nowrap"
          >
            <Download className="w-3.5 h-3.5" />
            {dict.events.exportJson}
          </button>
        </div>
      </div>

      {/* Filters */}
      <div className="flex flex-wrap items-center gap-3 justify-between">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1 p-1 rounded-lg bg-[#10151C] border border-slate-800/80">
            {(
              [
                { id: 'all', label: dict.common.all },
                { id: 'info', label: dict.levels.info },
                { id: 'warning', label: dict.levels.warning },
                { id: 'error', label: dict.levels.error },
                { id: 'critical', label: dict.levels.critical },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                onClick={() => setLevel(opt.id)}
                className={`px-2.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                  level === opt.id
                    ? 'bg-[#1C2432] text-white'
                    : 'text-[#8A96A8] hover:text-[#E6ECF5]'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>

          <select
            value={category}
            onChange={(e) => setCategory(e.target.value as 'all' | EventCategory)}
            aria-label={dict.events.filterCategoryAria}
            className="px-3 py-2 text-xs rounded-lg bg-[#10151C] border border-slate-800/80 text-[#E6ECF5] focus:outline-none focus:border-[#14B8A6]"
          >
            <option value="all">{dict.categories.all}</option>
            <option value="sistema">{dict.categories.sistema}</option>
            <option value="servicios">{dict.categories.servicios}</option>
            <option value="fastapi">{dict.categories.fastapi}</option>
            <option value="telegram">{dict.categories.telegram}</option>
            <option value="seguridad">{dict.categories.seguridad}</option>
            <option value="usuarios">{dict.categories.usuarios}</option>
            <option value="energia">{dict.categories.energia}</option>
            <option value="archivos">{dict.categories.archivos}</option>
            <option value="baul">{dict.categories.baul}</option>
            <option value="openvpn">{dict.categories.openvpn}</option>
            <option value="red">{dict.categories.red}</option>
          </select>
        </div>

        <div className="relative w-full sm:w-72">
          <Search className="w-3.5 h-3.5 text-[#64748B] absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={dict.events.searchPlaceholder}
            className="w-full pl-9 pr-3 py-2 text-xs rounded-lg bg-[#10151C] border border-slate-800/80 text-white placeholder:text-[#64748B] focus:outline-none focus:border-[#14B8A6]"
          />
        </div>
      </div>

      {/* Table */}
      <div className="surface-card rounded-2xl overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-white/[0.08] text-xs text-[#8A96A8] bg-[#0D1117]/60">
                <th className="text-left font-medium px-5 py-3">{dict.events.colTimestamp}</th>
                <th className="text-left font-medium px-4 py-3">{dict.events.colLevel}</th>
                <th className="text-left font-medium px-4 py-3">{dict.events.colCategory}</th>
                <th className="text-left font-medium px-4 py-3">{dict.events.colActor}</th>
                <th className="text-left font-medium px-5 py-3">{dict.events.colEvent}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/[0.06]">
              {filtered.map((evt) => {
                const lv = levelInfo(evt.level, dict);
                return (
                  <tr key={evt.id} className="hover:bg-[#141A23]/80 transition-colors">
                    <td className="px-5 py-3 font-mono text-[11px] tabular-nums text-[#8A96A8] whitespace-nowrap">
                      {formatDateTime(evt.timestamp, locale)}
                    </td>
                    <td className={`px-4 py-3 text-xs font-medium whitespace-nowrap ${lv.color}`}>
                      {lv.label}
                    </td>
                    <td className="px-4 py-3 text-xs text-[#A5B4C7] whitespace-nowrap">
                      {dict.categories[evt.category] || evt.category}
                    </td>
                    <td className="px-4 py-3 text-xs whitespace-nowrap">
                      <div className="font-mono text-white">{evt.actor}</div>
                      <div className="text-[11px] text-[#7C8BA1]">{evt.actorRole}</div>
                    </td>
                    <td className="px-5 py-3">
                      <div className="text-xs font-medium text-white">{evt.action}</div>
                      <div className="text-xs text-[#8A96A8] mt-0.5 break-words">{evt.detail}</div>
                    </td>
                  </tr>
                );
              })}
              {filtered.length === 0 && (
                <tr>
                  <td colSpan={5} className="px-5 py-10 text-center text-xs text-[#8A96A8]">
                    {dict.events.empty}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
