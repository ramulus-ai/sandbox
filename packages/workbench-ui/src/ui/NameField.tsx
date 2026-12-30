// SPDX-License-Identifier: AGPL-3.0-only
import { isValidName } from "@sandbox/sdk"
import { useId } from "react"
import { useLocale } from "../model/locale.tsx"

export function NameField({ name, change }: { name: string; change: (value: string) => void }) {
  const { t } = useLocale()
  const help = useId()
  const invalid = !!name && !isValidName(name.trim())
  return (
    <div>
      <label>
        {t("name")}
        <input
          required
          value={name}
          aria-invalid={invalid}
          aria-describedby={invalid ? help : undefined}
          onChange={(e) => change(e.target.value)}
        />
      </label>
      {invalid && (
        <small id={help} role="alert">
          {t("invalidName")}
        </small>
      )}
    </div>
  )
}
