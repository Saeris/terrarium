import { evidence } from "@saeris/terrarium/vitest";

// A test that fails says what went wrong in the sandbox while it ran.
evidence(process.env.TERRARIUM_URL);
