import { state } from '../../modules/state.js'
import { persistAutoBalanceFallback } from '../v5-extras/api-extras.js'
import { dispatchWindowEvent, h } from '../v5-extras/dom-utils.js'
import { MONTHLY_PASS_EXHAUSTED_COPY, buildExternalCheckoutLink } from '../v5-extras/plans-store-checkout.js'

export function buildStreamQuotaNotice({ doc, win, storageOverride, quotaStatus, onShowToast, onSyncFromState }) {
  const { monthlyPassOnly, hasSharedBalance, storeCheckoutUrl, storeTopUpUrl } = quotaStatus
  const openPlans = () => dispatchWindowEvent('xuzhang:open-plans', { source: 'stream' }, win)
  const button = (text, click) => h('button', { type: 'button', text, on: { click } }, [], doc)

  async function resumeWithBalance() {
    try {
      const persisted = await persistAutoBalanceFallback(true, { storage: storageOverride })
      if (persisted && persisted.ok === false) {
        onShowToast?.('开启余额续接失败，请稍后重试', 'warn')
        return
      }
    } catch (err) {
      onShowToast?.(err?.message || '开启余额续接失败，请稍后重试', 'warn')
      return
    }
    const next = { ...quotaStatus, state: 'low', autoBalanceFallback: true, resumedWithBalance: true }
    state.v5QuotaStatus = next
    onShowToast?.('已启用余额续接，正从断点恢复…', 'ok')
    dispatchWindowEvent('xuzhang:quota-status', next, win)
    dispatchWindowEvent('xuzhang:quota-resume', { sharedBalanceCny: next.sharedBalanceCny }, win)
    onSyncFromState?.()
  }

  let primary
  if (!monthlyPassOnly && hasSharedBalance) {
    primary = button('使用余额续接', resumeWithBalance)
  } else {
    const text = monthlyPassOnly ? '开通或升级月卡 ↗' : '前往充值 ↗'
    primary = buildExternalCheckoutLink(doc, {
      href: monthlyPassOnly ? storeCheckoutUrl : storeTopUpUrl || storeCheckoutUrl,
      text, className: 'v6-stream-quota-link',
    }) || button(text, openPlans)
  }

  return h('div', { class: 'v6-stream-quota-notice', role: 'status' }, [
    h('div', {
      class: 'v6-stream-quota-title',
      text: monthlyPassOnly ? MONTHLY_PASS_EXHAUSTED_COPY : '额度已用尽 · 上下文已完整保留',
    }, [], doc),
    h('div', { class: 'v6-stream-quota-actions' }, [primary, button('查看套餐', openPlans)], doc),
  ], doc)
}
