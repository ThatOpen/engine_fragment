import { expect, test } from "vitest";
import { ItemAttributes } from "./item-attributes";

test("setType() takes a type name, and still a number", () => {
  const attributes = new ItemAttributes(1, [
    ["Name", { value: "Wall", type: "IFCLABEL" }],
  ]);

  attributes.setType("Name", "IFCTEXT");
  expect(attributes.get("Name")).toEqual({ value: "Wall", type: "IFCTEXT" });

  attributes.setType("Name", 1);
  expect(attributes.get("Name")).toEqual({ value: "Wall", type: 1 });
});
