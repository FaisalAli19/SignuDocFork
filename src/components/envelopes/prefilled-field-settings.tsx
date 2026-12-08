"use client";

import { useState } from "react";

import {
  MAX_PREFILL_VALUE_LENGTH,
  PREFILL_KEY_PATTERN,
} from "@/lib/schemas/field";
import type { FieldPlacement } from "@/lib/schemas/field";

type PrefilledFieldSettingsProps = {
  /** Unique per editor: the editor is on the page twice. */
  editorId: string;
  field: Pick<FieldPlacement, "prefillKey" | "prefillValue">;
  onSetPrefillKey: (prefillKey: string) => void;
  onSetPrefillValue: (prefillValue: string | undefined) => void;
};

/** Lowercase letters, digits and underscores, at most 40: what a key may be. */
export function toPrefillKey(typed: string): string {
  return typed
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .slice(0, 40);
}

/**
 * The key and the value of a Sender fills field. The value is printed on the
 * document and signers cannot change it; a template keeps only the key, and
 * the value is given each time it is sent.
 */
export function PrefilledFieldSettings({
  editorId,
  field,
  onSetPrefillKey,
  onSetPrefillValue,
}: PrefilledFieldSettingsProps) {
  // Kept as typed, so a half-typed key or a trailing space survives.
  const [keyDraft, setKeyDraft] = useState(field.prefillKey ?? "");
  const [valueDraft, setValueDraft] = useState(field.prefillValue ?? "");
  const keyId = `${editorId}-prefill-key`;
  const valueId = `${editorId}-prefill-value`;
  const keyIsValid = PREFILL_KEY_PATTERN.test(keyDraft);

  return (
    <div className="space-y-4">
      <div>
        <label
          className="block px-1 text-[0.8125rem] font-semibold text-(--secondary)"
          htmlFor={keyId}
        >
          Key
        </label>
        <input
          aria-describedby={`${keyId}-help`}
          aria-invalid={!keyIsValid}
          className="field-input mt-2 font-mono"
          id={keyId}
          maxLength={40}
          onChange={(event) => {
            const key = toPrefillKey(event.target.value);

            setKeyDraft(key);

            if (PREFILL_KEY_PATTERN.test(key)) {
              onSetPrefillKey(key);
            }
          }}
          placeholder="book_title"
          spellCheck={false}
          value={keyDraft}
        />
        <p
          className={`mt-1.5 px-1 text-xs leading-5 ${
            keyIsValid ? "text-(--tertiary)" : "font-semibold text-(--warning)"
          }`}
          id={`${keyId}-help`}
        >
          {keyIsValid
            ? "Used to fill this in when sending from the API, e.g. book_title."
            : "Give it a key: lowercase letters, digits or _."}
        </p>
      </div>

      <div>
        <label
          className="block px-1 text-[0.8125rem] font-semibold text-(--secondary)"
          htmlFor={valueId}
        >
          Value
        </label>
        <input
          aria-describedby={`${valueId}-help`}
          className="field-input mt-2"
          id={valueId}
          maxLength={MAX_PREFILL_VALUE_LENGTH}
          onChange={(event) => {
            setValueDraft(event.target.value);
            onSetPrefillValue(event.target.value.trim() || undefined);
          }}
          value={valueDraft}
        />
        <p
          className="mt-1.5 px-1 text-xs leading-5 text-(--tertiary)"
          id={`${valueId}-help`}
        >
          Printed on the document; signers can&apos;t change it. Leave it empty
          in a template: it is filled in each time it is sent.
        </p>
      </div>
    </div>
  );
}
