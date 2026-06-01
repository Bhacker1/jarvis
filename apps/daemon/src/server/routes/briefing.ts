import { Hono } from "hono";
import { composeBriefing, runBriefing } from "../../modules/briefing";

const r = new Hono();

r.get("/", async (c) => c.json(await composeBriefing()));

r.post("/run", async (c) => c.json(await runBriefing(true)));

export default r;
