import { DateTime } from "luxon"

export function createSessionContextFormatter(locale: string) {
  return {
    number(value: number | null | undefined) {
      if (value === undefined) return "—"
      if (value === null) return "—"
      return value.toLocaleString(locale)
    },
    percent(value: number | null | undefined) {
      if (value === undefined) return "—"
      if (value === null) return "—"
      return value.toLocaleString(locale) + "%"
    },
    time(value: number | string | null | undefined) {
      const date = typeof value === "number" && Number.isFinite(value)
        ? DateTime.fromMillis(value)
        : typeof value === "string"
          ? DateTime.fromISO(value, { setZone: true }).toLocal()
          : undefined
      if (!date?.isValid) return "—"
      return date.setLocale(locale).toLocaleString(DateTime.DATETIME_MED)
    },
    currency(value: number | null | undefined) {
      if (value === undefined || value === null) return "—"
      return new Intl.NumberFormat(locale, {
        style: "currency",
        currency: "USD",
        minimumFractionDigits: value > 0 && value < 0.01 ? 4 : 2,
      }).format(value)
    },
    tokensPerSecond(value: number | null | undefined) {
      if (value === undefined || value === null) return "—"
      return `~${value.toLocaleString(locale, { maximumFractionDigits: 1 })}`
    },
    duration(value: number | null | undefined) {
      if (value === undefined || value === null) return "—"
      if (value < 60) return `${value.toFixed(1)}s`
      const total = Math.round(value)
      const days = Math.floor(total / 86_400)
      const hours = Math.floor((total % 86_400) / 3_600)
      const minutes = Math.floor((total % 3_600) / 60)
      const seconds = total % 60
      if (days > 0) return `${days}d ${hours}h ${minutes}m ${seconds}s`
      if (hours > 0) return `${hours}h ${minutes}m ${seconds}s`
      return `${minutes}m ${seconds}s`
    },
  }
}
// hmr-reload-probe
