import fs from "node:fs/promises";
import path from "node:path";
import { root } from "./data.js";

const defaultPath = path.join(root, "storage", "state.json");

export class JsonStore {
  constructor(filePath = process.env.STATE_FILE || defaultPath) { this.filePath = filePath; }

  async read() {
    try { return JSON.parse(await fs.readFile(this.filePath, "utf8")); }
    catch (error) {
      if (error.code !== "ENOENT") throw error;
      return { schemaVersion: 3, analyses: {}, reviews: {}, evaluations: {}, evaluationAnalyses: {}, activity: [], archivedWorkspace: null, releaseStatus: { released: false } };
    }
  }

  async write(state) {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    const temporary = `${this.filePath}.${process.pid}.tmp`;
    await fs.writeFile(temporary, JSON.stringify(state, null, 2), { mode: 0o600 });
    await fs.rename(temporary, this.filePath);
  }

  async update(mutator) {
    const state = await this.read();
    const result = await mutator(state);
    state.activity = state.activity.slice(-500);
    await this.write(state);
    return result;
  }
}

export const memoryStore = (initial = {}) => {
  let state = { schemaVersion: 3, analyses: {}, reviews: {}, evaluations: {}, evaluationAnalyses: {}, activity: [], archivedWorkspace: null, releaseStatus: { released: false }, ...initial };
  return {
    read: async () => structuredClone(state),
    update: async (mutator) => { const value = await mutator(state); return value; },
  };
};
