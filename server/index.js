import "dotenv/config";
import { createApp } from "./app.js";

const port = Number(process.env.PORT || 4173);
const host = process.env.HOST || "127.0.0.1";
const app = await createApp();
app.listen(port, host, () => {
  console.log(`AI Collections Agent is running at http://${host}:${port}`);
});
