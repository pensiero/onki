/** Manual trigger for the daily reminder, for testing the push path. */
import { sendDailyReminder } from './push.js';
console.log(JSON.stringify(await sendDailyReminder(), null, 2));
