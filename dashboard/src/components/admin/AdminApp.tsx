'use client';

import { useState } from 'react';
import {
  ArrowClockwise,
  Broadcast,
  ChartLineUp,
  Gauge,
  MusicNotes,
  Pulse,
  ShieldCheck,
  Terminal,
  TrendUp,
  UsersThree,
} from '@phosphor-icons/react';
import { OverviewSection, GrowthSection } from './GrowthSections';
import { GuildsSection } from './GuildSections';
import { CommandsSection, PlaybackSection, UsersSection } from './ActivitySections';
import { ControlsSection, LiveSection, StabilitySection } from './OpsSections';

const SECTIONS = [
  { key: 'overview', label: 'Overview', icon: ChartLineUp },
  { key: 'live', label: 'Live', icon: Broadcast },
  { key: 'guilds', label: 'Communities', icon: UsersThree },
  { key: 'growth', label: 'Growth', icon: TrendUp },
  { key: 'commands', label: 'Commands', icon: Terminal },
  { key: 'playback', label: 'Playback', icon: MusicNotes },
  { key: 'users', label: 'Users', icon: Pulse },
  { key: 'stability', label: 'Stability', icon: Gauge },
  { key: 'controls', label: 'Controls', icon: ShieldCheck },
] as const;

type SectionKey = typeof SECTIONS[number]['key'];

const RANGES = [7, 30, 90, 365];
const NO_RANGE: readonly SectionKey[] = ['live', 'controls'];

export function AdminApp({ username, preview }: { username: string; preview: boolean }) {
  const [section, setSection] = useState<SectionKey>('overview');
  const [days, setDays] = useState(30);
  const [refresh, setRefresh] = useState(0);
  const [openGuild, setOpenGuild] = useState<string | null>(null);
  const current = SECTIONS.find((entry) => entry.key === section)!;

  const openGuildDetail = (guildId: string) => {
    setOpenGuild(guildId);
    setSection('guilds');
  };

  return (
    <div className="admin-root">
      <aside className="admin-nav">
        <div className="admin-brand">
          <img src="/logo.png" alt="" width={28} height={28} />
          <span>Vinto Admin</span>
        </div>
        <nav>
          {SECTIONS.map((entry) => {
            const Icon = entry.icon;
            return (
              <button
                key={entry.key}
                type="button"
                className={entry.key === section ? 'active' : ''}
                onClick={() => {
                  setSection(entry.key);
                  if (entry.key !== 'guilds') setOpenGuild(null);
                }}
              >
                <Icon size={18} weight={entry.key === section ? 'fill' : 'regular'} />
                {entry.label}
              </button>
            );
          })}
        </nav>
        <div className="admin-nav-foot">
          <span>{username}</span>
          {preview ? <span className="admin-preview-note">Preview data</span> : null}
          <a href="/">Back to dashboard</a>
        </div>
      </aside>
      <main className="admin-main">
        <header className="admin-header">
          <h1>{current.label}</h1>
          <div className="admin-header-actions">
            {NO_RANGE.includes(section) ? null : (
              <div className="admin-range" role="group" aria-label="Time range">
                {RANGES.map((value) => (
                  <button key={value} type="button" className={value === days ? 'active' : ''} onClick={() => setDays(value)}>
                    {value === 365 ? '1 year' : `${value} days`}
                  </button>
                ))}
              </div>
            )}
            <button type="button" className="admin-icon-button" onClick={() => setRefresh((value) => value + 1)} aria-label="Reload">
              <ArrowClockwise size={18} />
            </button>
          </div>
        </header>
        <div className="admin-content" key={`${section}-${refresh}`}>
          {section === 'overview' ? <OverviewSection days={days} /> : null}
          {section === 'live' ? <LiveSection onOpenGuild={openGuildDetail} /> : null}
          {section === 'guilds' ? <GuildsSection days={days} openGuild={openGuild} onOpenGuild={setOpenGuild} /> : null}
          {section === 'growth' ? <GrowthSection days={days} onOpenGuild={openGuildDetail} /> : null}
          {section === 'commands' ? <CommandsSection days={days} onOpenGuild={openGuildDetail} /> : null}
          {section === 'playback' ? <PlaybackSection days={days} onOpenGuild={openGuildDetail} /> : null}
          {section === 'users' ? <UsersSection days={days} /> : null}
          {section === 'stability' ? <StabilitySection days={days} /> : null}
          {section === 'controls' ? <ControlsSection onOpenGuild={openGuildDetail} /> : null}
        </div>
      </main>
    </div>
  );
}
