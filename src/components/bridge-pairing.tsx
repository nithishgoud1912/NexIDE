"use client";
import { useEffect } from "react";
import { getBrowserBridgeToken } from "@/lib/bridge-pairing";

export function BridgePairing() {
  useEffect(() => { getBrowserBridgeToken(); }, []);
  return null;
}
