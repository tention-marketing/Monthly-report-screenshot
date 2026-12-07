import { describe, expect, it } from "vitest";
import type { ClientSetupSummary } from "@tention/report-schema";
import { clientSearchFields, filterClients, matchesClientSearch } from "./client-search.js";

const client = (name: string, accountLabel: string | null = null, clientId = name.toLowerCase().replace(/[^a-z0-9]+/g, "-")) =>
  ({ clientId, name, status: "READY", blockers: [], setup: { clientId, businessReview: accountLabel ? { dashboardUrl: "https://www.klaviyo.com/analytics/dashboards/01X", displayName: "Business Review", accountLabel } : null } }) as unknown as ClientSetupSummary;
const CLIENTS = [client("Adept Engraving LLC"), client("Arozen"), client("Bling'd Up"), client("Bud Naked"), client("Chrome Horse, LLC"), client("Club Furniture", "CL Club Furniture Inc")];
const names = (query: string) => filterClients(CLIENTS, query).map(({ name }) => name);

describe("client search matching", () => {
  it("1. an empty or blank search keeps every client, in order", () => {
    expect(names("")).toEqual(CLIENTS.map(({ name }) => name));
    expect(names("   ")).toEqual(CLIENTS.map(({ name }) => name));
  });
  it("2 + 3. exact and partial names", () => {
    expect(names("Arozen")).toEqual(["Arozen"]);
    expect(names("aro")).toEqual(["Arozen"]);
    expect(names("engraving")).toEqual(["Adept Engraving LLC"]);
    expect(names("b")).toEqual(["Bling'd Up", "Bud Naked", "Club Furniture"]);
  });
  it("4. is case insensitive", () => {
    expect(names("ARo")).toEqual(["Arozen"]);
    expect(names("CHROME")).toEqual(["Chrome Horse, LLC"]);
  });
  it("5. ignores leading, trailing and repeated whitespace", () => {
    expect(names("  arozen  ")).toEqual(["Arozen"]);
    expect(names("bud    naked")).toEqual(["Bud Naked"]);
    expect(names("\tchrome horse\n")).toEqual(["Chrome Horse, LLC"]);
  });
  it("6. names with apostrophes: with or without the punctuation", () => {
    expect(names("bling")).toEqual(["Bling'd Up"]);
    expect(names("bling'd")).toEqual(["Bling'd Up"]);
    expect(names("blingd up")).toEqual(["Bling'd Up"]);
  });
  it("7. names with commas: with or without the comma", () => {
    expect(names("chrome")).toEqual(["Chrome Horse, LLC"]);
    expect(names("horse, llc")).toEqual(["Chrome Horse, LLC"]);
    expect(names("chrome horse llc")).toEqual(["Chrome Horse, LLC"]);
  });
  it("8. no match returns no clients; typed punctuation matches only names that contain it", () => {
    expect(names("zzz")).toEqual([]);
    expect(names("'")).toEqual(["Bling'd Up"]);
    expect(names(",")).toEqual(["Chrome Horse, LLC"]);
  });
  it("also matches a different verified Klaviyo account name, but never internal IDs", () => {
    expect(names("inc")).toEqual(["Club Furniture"]);
    expect(clientSearchFields(client("Arozen", "Arozen"))).toEqual(["Arozen"]);
    expect(matchesClientSearch(client("Arozen", null, "internal-7f3a"), "7f3a")).toBe(false);
  });
  it("12. never changes the client data it filters", () => {
    const before = structuredClone(CLIENTS);
    filterClients(CLIENTS, "aro"); filterClients(CLIENTS, "");
    expect(CLIENTS).toEqual(before);
    expect(filterClients(CLIENTS, "")).not.toBe(CLIENTS);
  });
  it("filters 500 clients well within a keystroke", () => {
    const many = Array.from({ length: 500 }, (_, index) => client(`Client ${index} Holdings, LLC`, `Account ${index}`));
    const started = performance.now();
    for (const query of ["c", "cl", "cli", "client 4", "client 49", "holdings llc", "account 499"]) filterClients(many, query);
    expect(performance.now() - started).toBeLessThan(100);
    expect(filterClients(many, "client 499").map(({ name }) => name)).toEqual(["Client 499 Holdings, LLC"]);
  });
});
