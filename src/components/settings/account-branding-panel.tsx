"use client";

import { useEffect, useState } from "react";

import { BrandingPanel } from "@/components/settings/branding-panel";

// An account's own name, logo and color, shown on the documents it sends:
// on the signing pages, in the emails about them (the name is who they come
// from, and replies come to this account) and in the seal on the signed
// PDF. The logo is saved as soon as it is chosen; the name and color with
// the button.

const GENERIC_ERROR_MESSAGE = "Something went wrong. Please try again.";

type AccountBrandingView = {
  brandColor: string | null;
  displayName: string | null;
  logoUrl: string | null;
};

type BrandingResponse = {
  branding?: AccountBrandingView;
  error?: string;
} | null;

export function AccountBrandingPanel() {
  const [loaded, setLoaded] = useState(false);
  const [displayName, setDisplayName] = useState("");
  const [brandColor, setBrandColor] = useState("");
  const [logoUrl, setLogoUrl] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    let cancelled = false;

    void (async () => {
      try {
        const response = await fetch("/api/account/branding");
        const payload = (await response
          .json()
          .catch(() => null)) as BrandingResponse;

        if (cancelled) {
          return;
        }

        if (!response.ok || !payload?.branding) {
          setError(payload?.error ?? GENERIC_ERROR_MESSAGE);
          return;
        }

        setDisplayName(payload.branding.displayName ?? "");
        setBrandColor(payload.branding.brandColor ?? "");
        setLogoUrl(payload.branding.logoUrl);
        setLoaded(true);
      } catch {
        if (!cancelled) {
          setError(GENERIC_ERROR_MESSAGE);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  async function save() {
    setSaving(true);
    setError(null);
    setSaved(false);

    try {
      const response = await fetch("/api/account/branding", {
        body: JSON.stringify({ brandColor, displayName }),
        headers: { "content-type": "application/json" },
        method: "PUT",
      });
      const payload = (await response
        .json()
        .catch(() => null)) as BrandingResponse;

      if (!response.ok || !payload?.branding) {
        setError(payload?.error ?? GENERIC_ERROR_MESSAGE);
        return;
      }

      setDisplayName(payload.branding.displayName ?? "");
      setBrandColor(payload.branding.brandColor ?? "");
      setSaved(true);
    } catch {
      setError(GENERIC_ERROR_MESSAGE);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-5 border-t border-(--border) pt-8">
      <div className="space-y-2">
        <h3 className="text-lg font-extrabold tracking-[-0.02em] text-(--fg)">
          Branding
        </h3>
        <p className="max-w-2xl text-sm leading-6 text-(--secondary)">
          The name signers see on the documents you send: on the signing pages,
          in the seal on the signed PDF, and as who the emails come from.
          Replies to those emails come to your account&rsquo;s email address.
          Leave it empty to use the site&rsquo;s name.
        </p>
      </div>

      <label className="grid max-w-xl gap-1.5">
        <span className="text-[0.8125rem] font-semibold text-(--secondary)">
          Name
        </span>
        <input
          autoComplete="organization"
          className="field-input"
          disabled={!loaded || saving}
          maxLength={120}
          name="account-display-name"
          onChange={(event) => {
            setDisplayName(event.target.value);
            setSaved(false);
          }}
          placeholder="For example: Acme Press"
          value={displayName}
        />
      </label>

      <BrandingPanel
        brandColor={brandColor}
        disabled={!loaded || saving}
        logoUrl={logoUrl}
        onBrandColorChange={(value) => {
          setBrandColor(value);
          setSaved(false);
        }}
        onLogoChange={setLogoUrl}
        owner="account"
      />

      <div className="flex flex-wrap items-center gap-3">
        <button
          className="btn-quiet min-h-12 px-5 text-sm"
          disabled={!loaded || saving}
          onClick={() => void save()}
          type="button"
        >
          {saving ? "Saving..." : "Save name and color"}
        </button>
        {error ? (
          <p className="text-xs font-semibold text-(--danger)" role="alert">
            {error}
          </p>
        ) : saved ? (
          <p className="text-xs font-semibold text-(--secondary)" role="status">
            Saved.
          </p>
        ) : null}
      </div>
    </div>
  );
}
