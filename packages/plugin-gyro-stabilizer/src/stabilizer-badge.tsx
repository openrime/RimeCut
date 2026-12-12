"use client";

import type { ReactNode } from "react";
import { WavesIcon } from "lucide-react";

export function getStabilizerBadge(asset: Record<string, unknown>): ReactNode | null {
  const gyro = asset.gyro as { hasImu?: boolean; hasQuaternions?: boolean } | undefined;
  if (!gyro?.hasImu && !gyro?.hasQuaternions) {
    return null;
  }

  return <WavesIcon size={12} />;
}
