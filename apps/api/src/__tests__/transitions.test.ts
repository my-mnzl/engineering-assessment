import {
  APPLICATION_STATUSES,
  isValidTransition,
  TERMINAL_STATUSES,
  type ApplicationStatus,
} from "@assessment/contracts";
import { describe, expect, it } from "vitest";

describe("isValidTransition", () => {
  it("allows the forward happy path", () => {
    expect(isValidTransition("SUBMITTED", "IN_REVIEW")).toBe(true);
    expect(isValidTransition("IN_REVIEW", "OFFERED")).toBe(true);
    expect(isValidTransition("OFFERED", "APPROVED")).toBe(true);
    expect(isValidTransition("APPROVED", "DISBURSED")).toBe(true);
  });

  it("allows a decline from IN_REVIEW or OFFERED", () => {
    expect(isValidTransition("IN_REVIEW", "DECLINED")).toBe(true);
    expect(isValidTransition("OFFERED", "DECLINED")).toBe(true);
  });

  it("rejects a decline directly from SUBMITTED, per the diagram", () => {
    expect(isValidTransition("SUBMITTED", "DECLINED")).toBe(false);
  });

  it("rejects skipping states", () => {
    expect(isValidTransition("SUBMITTED", "OFFERED")).toBe(false);
    expect(isValidTransition("SUBMITTED", "APPROVED")).toBe(false);
    expect(isValidTransition("IN_REVIEW", "APPROVED")).toBe(false);
    expect(isValidTransition("IN_REVIEW", "DISBURSED")).toBe(false);
  });

  it("rejects moving backwards", () => {
    expect(isValidTransition("OFFERED", "IN_REVIEW")).toBe(false);
    expect(isValidTransition("APPROVED", "OFFERED")).toBe(false);
  });

  it("rejects a no-op self transition for every status", () => {
    for (const status of APPLICATION_STATUSES) {
      expect(isValidTransition(status, status)).toBe(false);
    }
  });

  it("has no outgoing transitions from either terminal status", () => {
    for (const status of TERMINAL_STATUSES) {
      for (const target of APPLICATION_STATUSES) {
        expect(isValidTransition(status as ApplicationStatus, target)).toBe(
          false,
        );
      }
    }
  });
});
