import type { Metadata } from "next";
import type { ReactNode } from "react";
import { connection } from "next/server";

import { BrandingProvider } from "@/components/layout/branding-provider";
import { getInstallMetadata } from "@/lib/install";
import { brandingForSigningToken } from "@/lib/account-branding";
import { publicBranding } from "@/lib/branding";

export async function generateMetadata(): Promise<Metadata> {
  await connection();

  return getInstallMetadata();
}

// Signing pages carry the name of the organization that sent the document.
export default async function SigningLayout({
  children,
  params,
}: Readonly<{
  children: ReactNode;
  params: Promise<{ token: string }>;
}>) {
  await connection();

  // The branding of the account that sent it, over the install's.
  const { token } = await params;

  return (
    <BrandingProvider
      branding={publicBranding(await brandingForSigningToken(token))}
    >
      {children}
    </BrandingProvider>
  );
}
