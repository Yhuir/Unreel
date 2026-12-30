declare const __UNREEL_COMMERCIAL_API_URL__: string | undefined

export function validateCommercialApiUrl(value: string | undefined, allowLoopback = false) {
  if (!value) return
  const url = URL.parse(value)
  const loopback =
    allowLoopback && url?.protocol === 'http:' && /^http:\/\/(127\.0\.0\.1|localhost)(?=[:/]|$)/i.test(value)
  if (
    !url ||
    (url.protocol !== 'https:' && !loopback) ||
    !/^https?:\/\//i.test(value) ||
    url.username ||
    url.password ||
    value.length > 2048 ||
    /[?#\s\\]/.test(value)
  )
    throw new Error('UNREEL_COMMERCIAL_API_URL 必须是真实有效的 HTTPS 服务地址。')
  return url.href.replace(/\/$/, '')
}

export function commercialApiUrl(packaged: boolean) {
  const builtIn =
    typeof __UNREEL_COMMERCIAL_API_URL__ === 'undefined' ? undefined : __UNREEL_COMMERCIAL_API_URL__
  return (
    validateCommercialApiUrl(builtIn) ??
    (packaged ? undefined : validateCommercialApiUrl(process.env.UNREEL_COMMERCIAL_API_URL, true))
  )
}
