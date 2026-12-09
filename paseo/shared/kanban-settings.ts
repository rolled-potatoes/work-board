import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import { stages } from "./board";

export const kanbanPreferences = z.object({
  period: z.enum(["24h", "7d", "all"]).catch("7d"),
  collapsed: z.array(z.unknown()).catch([]).transform((values) =>
    Object.keys(stages).filter((stage) => values.includes(stage)) as (keyof typeof stages)[]),
  expandedCompleted: z.array(z.unknown()).catch([]).transform((values) =>
    values.filter((value): value is string => typeof value === "string")),
});

export const kanbanSettings = defineSettings({
  id: "kanban",
  scope: "device",
  version: 1,
  schema: z.object({ hosts: z.record(z.string(), kanbanPreferences.catch(kanbanPreferences.parse({}))).catch({}) }),
});
