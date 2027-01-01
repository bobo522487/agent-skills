// Human-readable CLI output formatters for init, change, install, uninstall, doctor, and update.
// Paired with uniform --json output across all sdd subcommands.

function formatHostHeader(item) {
  const host = item?.host || 'unknown';
  if (item?.dryRun) return `• ${host} (dry-run)`;
  if (item?.installed) return `✓ ${host} 已安装`;
  if (item?.uninstalled) return `✓ ${host} 已卸载`;
  if (item?.wasInstalled === false) return `- ${host} 未安装（跳过）`;
  return `• ${host}`;
}

export function formatInitReport(report) {
  const lines = [];
  const prefix = report?.dryRun ? '[dry-run] ' : '';
  lines.push(`✓ ${prefix}sdd init 完成（${report?.cwd || process.cwd()}）`);

  const created = report?.created ?? [];
  const updated = report?.updated ?? [];
  const skipped = report?.skipped ?? [];
  if (created.length > 0) lines.push(`  新增：${created.join(', ')}`);
  if (updated.length > 0) lines.push(`  更新：${updated.join(', ')}`);
  if (skipped.length > 0) lines.push(`  跳过（已存在）：${skipped.join(', ')}`);

  if (report?.gate?.created) {
    lines.push(`  物理门禁：已生成 ${report.gate.path || '.sdd-forge.json'}`);
  } else if (report?.gate?.reason) {
    lines.push(`  物理门禁：${report.gate.reason}`);
  }

  const hosts = report?.hosts;
  if (hosts) {
    if (hosts.mode === 'already-ready' && hosts.ready?.length > 0) {
      lines.push(`  宿主环境：已就绪（${hosts.ready.join(', ')}）`);
    } else if (hosts.mode === 'dry-run' && hosts.pending?.length > 0) {
      lines.push(`  宿主环境（dry-run）：待补装 ${hosts.pending.join(', ')}`);
    } else if (hosts.installed?.length > 0) {
      lines.push(`  宿主环境：已补装 ${hosts.installed.join(', ')}`);
      if (hosts.skipped?.length > 0) {
        lines.push(`  宿主跳过：${hosts.skipped.join(', ')}`);
      }
    } else if (hosts.mode === 'skipped' && hosts.reason === 'cancelled') {
      lines.push('  宿主环境：已跳过（可随时运行 sdd install 补装）');
    } else if (hosts.mode === 'skipped' && hosts.reason === 'none-selected') {
      lines.push('  宿主环境：未选择任何宿主（可随时运行 sdd install 补装）');
    } else if (hosts.mode === 'skipped' && hosts.reason === 'no-install') {
      lines.push('  宿主环境：已跳过（--no-install）');
    }
    if (Array.isArray(hosts.failed) && hosts.failed.length > 0) {
      for (const item of hosts.failed) {
        lines.push(`  ! 宿主补装失败（${item.host}）：${item.error}`);
      }
    }
  }

  lines.push('  下一步：运行 sdd check 校验文档与门禁，或 sdd change new <name> 创建变更包。');
  return `${lines.join('\n')}\n`;
}

export function formatChangeReport(report, subcmd) {
  if (!report) return '✗ sdd change 无输出\n';
  if (report.ok === false) {
    const lines = [`✗ sdd change ${subcmd || ''} 失败：${report.error || report.message || '未知错误'}`];
    if (report.hint) lines.push(`  建议：${report.hint}`);
    return `${lines.join('\n')}\n`;
  }

  if (subcmd === 'new') {
    const kindLabel = report.skipSpecs ? '无行为变更 / skip_specs' : report.kind || report.type || 'feature';
    const lines = [`✓ 已创建变更包：${report.name}（${kindLabel}）`];
    if (report.dir) lines.push(`  目录：${report.dir}`);
    if (Array.isArray(report.files) && report.files.length > 0) {
      lines.push(`  文件：${report.files.join(', ')}`);
    }
    lines.push('  下一步：补全 spec.md / tasks.md 后开工，交付后运行 sdd change archive ' + report.name);
    return `${lines.join('\n')}\n`;
  }

  if (subcmd === 'status') {
    const active = report.changes ?? report.active ?? [];
    const archived = report.archived ?? [];
    const lines = [`sdd change status：活跃 ${active.length} 个，已归档 ${archived.length} 个`];
    for (const item of active) {
      const done = item.done ?? item.completedTasks ?? 0;
      const total = item.total ?? item.totalTasks ?? 0;
      const spec = item.specTarget ? ` -> ${item.specTarget}` : '';
      lines.push(`  • ${item.name} [${done}/${total}]${spec}`);
    }
    if (active.length === 0) {
      lines.push('  （当前无活跃变更包，可运行 sdd change new <name> 创建）');
    }
    return `${lines.join('\n')}\n`;
  }

  if (subcmd === 'archive') {
    const lines = [`✓ 已归档变更包：${report.name}`];
    if (report.archivedDir || report.archiveDir) lines.push(`  归档路径：${report.archivedDir || report.archiveDir}`);
    if (report.targetSpec || report.specTarget) lines.push(`  活体规格：${report.targetSpec || report.specTarget}`);
    if (report.skippedSpecs) lines.push('  规格同步：无行为变更（skip_specs: true）');
    if (Array.isArray(report.warnings) && report.warnings.length > 0) {
      for (const w of report.warnings) lines.push(`  ! 警告：${w}`);
    }
    return `${lines.join('\n')}\n`;
  }

  return `${JSON.stringify(report, null, 2)}\n`;
}

export function formatInstallReport(report) {
  const lines = [];
  const results = report?.results ?? [];
  const hostItems = results.filter((r) => r && !r.init);
  const initItem = results.find((r) => r && r.init)?.init;
  const isDryRun = hostItems.some((r) => r.dryRun);

  lines.push(
    isDryRun
      ? `sdd install (dry-run)：预计安装 ${hostItems.length} 个宿主`
      : `✓ sdd install 完成（${hostItems.length} 个宿主）`
  );

  for (const item of hostItems) {
    lines.push(`  ${formatHostHeader(item)}`);
    if (item.hooks?.installed) {
      lines.push(`    原生门禁钩子：${item.hooks.events.join(', ')} (${item.hooks.settingsPath})`);
    } else if (item.hooks?.error) {
      lines.push(`    ! 原生门禁钩子注册失败：${item.hooks.error}`);
    }
    if (Array.isArray(item.upstreamSkills) && item.upstreamSkills.length > 0) {
      lines.push(`    上游技能：${item.upstreamSkills.join(', ')}`);
    }
    if (item.upstreamFallback) {
      lines.push(
        `    ! 网络降级（fallback: offline，来源 ${item.upstreamFallback.from}）：已使用内置核心技能包`
      );
      if (item.upstreamFallback.skippedOptional?.length > 0) {
        lines.push(
          `    ! 离线模式跳过未内置的可选技能：${item.upstreamFallback.skippedOptional.join(', ')}`
        );
      }
    }
  }

  if (initItem) {
    lines.push('');
    lines.push(formatInitReport(initItem).trimEnd());
  } else if (!isDryRun) {
    lines.push('  下一步：在目标仓库运行 sdd init 初始化文档契约，或运行 sdd doctor 检查健康度。');
  }
  return `${lines.join('\n')}\n`;
}

export function formatUninstallReport(report) {
  const results = report?.results ?? [];
  if (results.length === 0) {
    return '✓ sdd uninstall：未检测到已安装的目标宿主，无需卸载。\n';
  }
  const lines = [`✓ sdd uninstall 完成（处理 ${results.length} 个宿主）`];
  for (const item of results) {
    lines.push(`  ${formatHostHeader(item)}`);
  }
  return `${lines.join('\n')}\n`;
}

export function formatDoctorReport(report) {
  const statusIcon = report?.healthy ? '✓' : '✗';
  const lines = [`${statusIcon} sdd doctor：${report?.healthy ? '全部健康' : '存在待修复项'}`];
  for (const h of report?.hosts ?? []) {
    const icon = h.healthy ? '✓' : '✗';
    lines.push(`  ${icon} ${h.host}`);
    if (Array.isArray(h.issues) && h.issues.length > 0) {
      for (const issue of h.issues) lines.push(`    - ${issue}`);
    }
    if (Array.isArray(h.hookIssues) && h.hookIssues.length > 0) {
      for (const issue of h.hookIssues) lines.push(`    - ${issue}`);
    }
    if (Array.isArray(h.fixed) && h.fixed.length > 0) {
      const summary = h.fixed.map((f) => `${f.target || f.skill || 'item'}(${f.status})`).join(', ');
      lines.push(`    已修复：${summary}`);
    }
  }
  if (report?.update) {
    if (report.update.notice) {
      lines.push(`  ${report.update.notice}`);
    } else if (report.update.checked) {
      lines.push(`  版本检查：当前已是最新稳定版（v${report.update.currentVersion}）`);
    } else if (report.update.disabled) {
      lines.push('  版本检查：已通过 SDD_FORGE_NO_UPDATE_CHECK=1 禁用');
    } else if (report.update.error) {
      lines.push(`  版本检查：跳过（${report.update.error}）`);
    }
  }
  if (!report?.healthy) {
    lines.push('  建议：运行 sdd doctor --fix 自动修复本地宿主配置。');
  }
  return `${lines.join('\n')}\n`;
}

export function formatUpdateReport(report) {
  const lines = [];
  const u = report?.update;
  if (u?.hasUpdate) {
    lines.push(`! ${u.notice}`);
    if (report.upgradeCommand) {
      lines.push(`  推荐升级命令：${report.upgradeCommand}`);
    }
  } else if (u?.checked) {
    lines.push(`✓ 当前已是最新稳定版（v${report.currentVersion}）`);
  } else if (u?.disabled) {
    lines.push(`• 远端版本检查已禁用（当前 v${report.currentVersion}）`);
  } else {
    lines.push(`! 无法连接 GitHub 检查远端版本（${u?.error || 'unknown'}），当前版本 v${report.currentVersion}`);
  }

  if (Array.isArray(report?.hosts)) {
    const modeLabel = report.dryRun ? '（dry-run）' : '';
    lines.push(`  本地宿主自检${modeLabel}：${report.healthy ? '全部健康' : '存在待修复项'}`);
    for (const h of report.hosts) {
      const icon = h.healthy ? '✓' : '✗';
      lines.push(`    ${icon} ${h.host}`);
      if (Array.isArray(h.fixed) && h.fixed.length > 0) {
        const summary = h.fixed.map((f) => `${f.target || f.skill || 'item'}(${f.status})`).join(', ');
        lines.push(`      已修复：${summary}`);
      }
    }
  }
  return `${lines.join('\n')}\n`;
}
