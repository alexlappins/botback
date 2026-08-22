import { Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

/**
 * Which modules a guild has configured, and how to wipe one.
 *
 * Declared as SQL descriptors rather than ten injected repositories: the dev
 * panel only needs a yes/no plus a summary line, and a module table that does
 * not exist yet (or was renamed) degrades to "unknown" instead of crashing the
 * whole server card.
 */
interface ModuleDescriptor {
  key: string;
  label: string;
  table: string;
  idColumn: string;
  /** SQL boolean expression deciding whether the module counts as ON. */
  enabledSql: string;
  /** Extra tables wiped together with the main one on reset. */
  extraTables?: { table: string; idColumn: string }[];
}

const MODULES: ModuleDescriptor[] = [
  { key: 'welcome', label: 'Welcome', table: 'welcome_configs', idColumn: 'guild_id', enabledSql: 'enabled',
    extraTables: [{ table: 'welcome_templates', idColumn: 'guild_id' }] },
  { key: 'goodbye', label: 'Goodbye', table: 'goodbye_configs', idColumn: 'guild_id', enabledSql: 'enabled',
    extraTables: [{ table: 'goodbye_templates', idColumn: 'guild_id' }] },
  { key: 'leveling', label: 'Leveling', table: 'server_leveling_settings', idColumn: 'server_id', enabledSql: 'enabled',
    extraTables: [
      { table: 'role_rewards', idColumn: 'server_id' },
      { table: 'no_xp_channels', idColumn: 'server_id' },
      { table: 'no_xp_roles', idColumn: 'server_id' },
    ] },
  { key: 'logs', label: 'Server logs', table: 'log_settings', idColumn: 'guild_id',
    enabledSql: '(ban_enabled OR join_leave_enabled OR messages_enabled OR moderation_enabled OR channel_enabled OR server_enabled OR voice_enabled)' },
  { key: 'alerts', label: 'Watchdog alerts', table: 'alert_settings', idColumn: 'guild_id', enabledSql: 'enabled' },
  { key: 'security', label: 'Security suite', table: 'security_settings', idColumn: 'guild_id',
    enabledSql: "(age_filter_enabled OR shield_enabled OR anti_raid_action <> 'alert' OR anti_nuke_action <> 'alert')",
    extraTables: [{ table: 'security_whitelist', idColumn: 'guild_id' }] },
  { key: 'twitch', label: 'Twitch', table: 'stream_subscriptions', idColumn: 'guild_id', enabledSql: 'enabled' },
  { key: 'reactionRoles', label: 'Reaction roles', table: 'guild_reaction_roles', idColumn: 'guild_id', enabledSql: 'TRUE' },
  { key: 'templates', label: 'Message templates', table: 'guild_messages', idColumn: 'guild_id', enabledSql: 'TRUE' },
  { key: 'scheduled', label: 'Scheduled posts', table: 'scheduled_posts', idColumn: 'guild_id', enabledSql: 'enabled' },
  { key: 'personalization', label: 'Bot personalization', table: 'bot_personalization', idColumn: 'guild_id', enabledSql: 'enabled' },
];

export interface ModuleStatus {
  key: string;
  label: string;
  configured: boolean;
  enabled: boolean;
  rows: number;
  error?: string;
}

@Injectable()
export class GuildModulesService {
  private readonly logger = new Logger(GuildModulesService.name);

  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  async statusFor(guildId: string): Promise<ModuleStatus[]> {
    return Promise.all(
      MODULES.map(async (m) => {
        try {
          const [row] = await this.dataSource.query<{ total: string; on: string }[]>(
            `SELECT COUNT(*)::text AS total,
                    COUNT(*) FILTER (WHERE ${m.enabledSql})::text AS on
             FROM ${m.table} WHERE ${m.idColumn} = $1`,
            [guildId],
          );
          const total = Number(row?.total ?? 0);
          return {
            key: m.key,
            label: m.label,
            configured: total > 0,
            enabled: Number(row?.on ?? 0) > 0,
            rows: total,
          };
        } catch (e) {
          return {
            key: m.key,
            label: m.label,
            configured: false,
            enabled: false,
            rows: 0,
            error: (e as Error).message,
          };
        }
      }),
    );
  }

  /** Destructive: wipes a module's configuration for one guild. Owner-only. */
  async reset(guildId: string, moduleKey: string): Promise<{ deleted: number }> {
    const m = MODULES.find((x) => x.key === moduleKey);
    if (!m) throw new Error(`Unknown module: ${moduleKey}`);
    let deleted = 0;
    for (const t of [{ table: m.table, idColumn: m.idColumn }, ...(m.extraTables ?? [])]) {
      try {
        const res = await this.dataSource.query(
          `DELETE FROM ${t.table} WHERE ${t.idColumn} = $1`,
          [guildId],
        );
        deleted += Array.isArray(res) ? (res[1] as number) ?? 0 : 0;
      } catch (e) {
        this.logger.warn(`reset ${moduleKey}/${t.table}: ${(e as Error).message}`);
      }
    }
    return { deleted };
  }

  static keys(): string[] {
    return MODULES.map((m) => m.key);
  }
}
