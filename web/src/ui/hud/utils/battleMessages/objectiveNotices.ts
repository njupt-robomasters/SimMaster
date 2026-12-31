import type { HudNoticeEntry } from '../../hudTypes';
import type { NoticeWriter } from './noticeWriter';

function parseTeamToken(token?: string): 'red' | 'blue' | null {
  if (!token) return null;
  if (token === '红方' || /^red$/i.test(token)) return 'red';
  if (token === '蓝方' || /^blue$/i.test(token)) return 'blue';
  return null;
}

/** Base, outpost, power rune, fortress, control zone and dart events. */
export function formatObjectiveNotice(
  code: string | undefined,
  clean: string,
  team: 'red' | 'blue' | null,
  { pick, sideLabel, make, teamTone, persp }: NoticeWriter,
): HudNoticeEntry[] | undefined {
  const teamName = sideLabel(team ?? 'red');
  switch (code) {
    case 'base_destroyed':
      return persp(
        team,
        pick('我方基地已被摧毁', 'Our Base has been destroyed'),
        pick('摧毁敌方基地', 'Enemy Base destroyed'),
        pick(`${teamName}基地已被摧毁`, `${teamName} Base destroyed`),
        false,
        'error',
      );
    case 'base_low_hp_accel':
      return persp(
        team,
        pick('我方基地血量低于 4000，复活读条加速至 4 倍', 'Our Base HP below 4000: respawn accelerated to 4×'),
        pick('敌方基地血量低于 4000，敌方复活读条加速至 4 倍', 'Enemy Base HP below 4000: enemy respawn accelerated to 4×'),
        pick(`${teamName}基地血量低于 4000，复活读条加速至 4 倍`, `${teamName} Base HP below 4000: respawn accelerated to 4×`),
        false,
      );
    case 'base_shield_changed': {
      const enabled = /开启|enabled/i.test(clean);
      const tone = teamTone(team, enabled);
      return [make(pick(`${teamName}基地无敌护盾已${enabled ? '开启' : '关闭'}`, `${teamName} Base shield ${enabled ? 'enabled' : 'disabled'}`), tone)];
    }
    case 'outpost_destroyed_temporary': {
      const m = clean.match(/(红方|蓝方)前哨站被击毁[，,]\s*(红方|蓝方)/);
      const half = parseTeamToken(m?.[1]) ?? team ?? 'red';
      const holder = parseTeamToken(m?.[2]) ?? half;
      return persp(
        half,
        pick('我方前哨站被击毁，前哨阵地转为临时控制，基地失去无敌保护', 'Our Outpost destroyed; territory under temporary control (Base shield lifted)'),
        pick('敌方前哨站被击毁，敌方前哨阵地转为临时控制', 'Enemy Outpost destroyed; enemy territory under temporary control'),
        pick(`${sideLabel(half)}前哨站被击毁，${sideLabel(holder)}暂获前哨阵地临时控制`, `${sideLabel(half)} Outpost destroyed; ${sideLabel(holder)} holds temporary control`),
        false,
      );
    }
    case 'outpost_captured': {
      const m = clean.match(/(红方|蓝方)占领(红方|蓝方)前哨/);
      const capturer = parseTeamToken(m?.[1]) ?? team ?? 'red';
      const half = parseTeamToken(m?.[2]) ?? (capturer === 'red' ? 'blue' : 'red');
      return persp(
        capturer,
        pick('我方已临时控制敌方前哨阵地', 'Temporarily captured enemy Outpost territory'),
        pick('我方前哨阵地已被敌方临时控制，基地失去无敌保护', 'Our Outpost territory temporarily captured by enemy (Base shield lifted)'),
        pick(`${sideLabel(capturer)}已临时控制${sideLabel(half)}前哨阵地`, `${sideLabel(capturer)} temporarily captured ${sideLabel(half)} Outpost territory`),
      );
    }
    case 'outpost_restored': {
      const m = clean.match(/(红方|蓝方)恢复(红方|蓝方)前哨/);
      const owner = parseTeamToken(m?.[1]) ?? team ?? 'red';
      const half = parseTeamToken(m?.[2]) ?? owner;
      return persp(
        owner,
        pick('我方已恢复前哨阵地完全控制', 'Restored full control of our Outpost territory'),
        pick('敌方已恢复前哨阵地完全控制', 'Enemy restored full control of their Outpost territory'),
        pick(`${sideLabel(owner)}已恢复${sideLabel(half)}前哨阵地完全控制`, `${sideLabel(owner)} restored full control of ${sideLabel(half)} Outpost territory`),
      );
    }
    case 'outpost_rebuilt':
      return [make(pick(`${teamName}前哨站重建成功`, `${teamName} Outpost rebuilt (500 HP)`), teamTone(team))];
    case 'power_rune_ready':
    case 'power_rune_activating':
    case 'power_rune_active': {
      const isLarge = /大能量机关|large/i.test(clean);
      const runeZh = isLarge ? '大能量机关' : '小能量机关';
      const runeEn = isLarge ? 'Large Power Rune' : 'Small Power Rune';
      if (code === 'power_rune_ready') {
        return [make(pick(`${runeZh}已刷新可激活次数`, `${runeEn} activation opportunity refreshed`), 'info')];
      }
      if (code === 'power_rune_activating') {
        return persp(
          team,
          pick(`我方正在激活${runeZh}`, `Our team is activating the ${runeEn}`),
          pick(`敌方正在激活${runeZh}`, `Enemy is activating the ${runeEn}`),
          pick(`${teamName}正在激活${runeZh}`, `${teamName} is activating the ${runeEn}`),
        );
      }
      return persp(
        team,
        pick(`${runeZh}已激活！`, `${runeEn} activated!`),
        pick(isLarge ? '敌方激活大能量机关' : '敌方激活小能量机关！', `Enemy activated ${runeEn}!`),
        pick(`${team ? teamName : ''}${runeZh}已激活！`, `${team ? `${teamName} ` : ''}${runeEn} activated!`),
        true,
        'success',
      );
    }
    case 'fortress_captured': {
      const m = clean.match(/(红方|蓝方)堡垒区已被(红方|蓝方)占领/);
      const defender: 'red' | 'blue' = m ? (m[1] === '蓝方' ? 'blue' : 'red') : 'blue';
      const capturer: 'red' | 'blue' = defender === 'red' ? 'blue' : 'red';
      const tone = teamTone(defender, false, 'error');
      return [
        make(pick(`${sideLabel(defender)}堡垒区已被${sideLabel(capturer)}占领完成`, `${sideLabel(defender)} Fortress captured by ${sideLabel(capturer)}`), tone, 'fort'),
        make(pick('基地护甲展开', 'Base armor unfolded'), tone, 'armor'),
      ];
    }
    case 'control_zone_captured': {
      const m = clean.match(/(红方|蓝方)已占领(.+)/);
      const owner = parseTeamToken(m?.[1]) ?? team ?? 'red';
      const zoneZh = m?.[2]?.trim() || '控制区';
      const zoneEn = zoneZh.includes('红方高地')
        ? 'Red High Ground'
        : zoneZh.includes('蓝方高地')
          ? 'Blue High Ground'
          : zoneZh.includes('中央')
            ? 'Center Control Zone'
            : 'Control Zone';
      return persp(
        owner,
        pick(`我方已占领${zoneZh}`, `Captured ${zoneEn}`),
        pick(`敌方已占领${zoneZh}`, `Enemy captured ${zoneEn}`),
        pick(`${sideLabel(owner)}已占领${zoneZh}`, `${sideLabel(owner)} captured ${zoneEn}`),
      );
    }
    case 'dart_gate_opened':
      return persp(
        team,
        pick('我方飞镖发射站闸门已开启（30 秒窗口）', 'Our Dart Launch Gate opened (30s window)'),
        pick('敌方飞镖发射站闸门已开启，请注意隐蔽', 'Enemy Dart Launch Gate opened! Take cover'),
        pick(`${teamName}飞镖发射站闸门已开启`, `${teamName} Dart Launch Gate opened`),
      );
    case 'dart_hit': {
      const isOutpost = /前哨站|outpost/i.test(clean);
      const isBase = /基地|base/i.test(clean);
      const targetZh = isOutpost ? '前哨站' : isBase ? '基地' : '目标';
      const targetEn = isOutpost ? 'Outpost' : isBase ? 'Base' : 'target';
      return persp(
        team,
        pick(`我方飞镖命中敌方${targetZh}`, `Our Dart struck enemy ${targetEn}`),
        pick(`敌方飞镖命中我方${targetZh}`, `Enemy Dart struck our ${targetEn}`),
        pick(`${teamName}飞镖命中${targetZh}`, `${teamName} Dart struck ${targetEn}`),
      );
    }
  }
}
