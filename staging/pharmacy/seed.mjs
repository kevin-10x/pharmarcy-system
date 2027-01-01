import {openStore} from "./store.mjs";
const [tenant,role,email]=process.argv.slice(2);
const store=openStore();
try {store.provision(tenant??"",role??"",email??"",process.env.PHARMACY_STAGE_PASSWORD);console.log("Synthetic account provisioned; no password printed.");}
catch {console.error("Could not provision. Confirm unique demo tenant/example email, owner first, and a synthetic password of at least 16 characters.");process.exitCode=1;}
finally {store.db.close();}
