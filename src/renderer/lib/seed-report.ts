import type { SeedReportView } from '../../shared/contracts/seed'

/**
 * A48 S3：恢复结果 → 一句人话。
 *
 * 三种形态都必须分开说，**不允许**把「忙 / 全跳过 / 失败」显示成「已恢复：新增 0 个」：
 * - `busy`：维护锁被别的作业占着，一个文件都没动（不是「做完了但没变化」）；
 * - `error`：整体失败，带原因；
 * - `applied`：恢复 N 个 / 跳过 M 个（你改过或自建，未覆盖）/ 失败 K 个 / 备份挽回 R 个。
 */
export function describeSeedReport(report: SeedReportView): string {
  if (report.status === 'busy') {
    return `没有恢复：${report.message ?? '另有维护作业在执行'}。请等它结束后重试`
  }
  if (!report.ok) {
    return `恢复失败（不影响使用）：${report.message ?? '未知原因'}`
  }
  const restored = report.seeded.length + report.upgraded.length
  const skipped = report.skippedUserModified.length + report.skippedUserOwned.length
  const parts = [`已恢复 ${String(restored)} 个`]
  if (skipped > 0) parts.push(`跳过 ${String(skipped)} 个（你改过或自建，未覆盖）`)
  if (report.failed.length > 0) {
    const firstReason = report.failed[0]?.reason ?? '未知原因'
    parts.push(`失败 ${String(report.failed.length)} 个（${firstReason}）`)
  }
  if (report.recovered.length > 0) {
    parts.push(`另有 ${String(report.recovered.length)} 个上次中断的技能已从备份恢复`)
  }
  if (restored === 0 && report.failed.length === 0) parts.push('没有需要恢复的内置技能')
  return parts.join('；')
}
