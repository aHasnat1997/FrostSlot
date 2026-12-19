import { env } from "@FrostSlot/env/server";

import { createApp } from "./app.factory";

async function bootstrap() {
  const app = await createApp();
  await app.listen(env.PORT, "0.0.0.0");
  console.log(`Server is running on http://0.0.0.0:${env.PORT}`);
}

bootstrap();
