import { Hono, type Context } from "hono";
import { controlStore, type AdminContext } from "../context.ts";
import { validate } from "../validation.ts";
import { PricingService } from "../../control/services/pricing.ts";
import { resourceIdSchema } from "../resource-schema.ts";
const service = (c: Context<AdminContext>) =>
  new PricingService(controlStore(c.env));
export const modelPriceRoutes = new Hono<AdminContext>()
  .get("/", async (c) => {
    return c.json(await service(c).list());
  })
  .get("/:id", validate("param", resourceIdSchema), async (c) => {
    return c.json(await service(c).get(c.req.valid("param").id));
  });
