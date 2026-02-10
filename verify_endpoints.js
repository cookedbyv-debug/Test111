import axios from 'axios';
import qs from 'qs';

const username = "TEST_USER"; // Replace with valid format if known (e.g., E22CSEU...)
const password = "TEST_PASSWORD";

const url = "https://student.bennetterp.camu.in/login/create";

const common = {
    password: password,
    user_type: "student",
    grant_type: "password",
    scope: "student"
};

const keys_to_try = [
    "username", "user_name", "user", "login", "email", "admission_no", "enrollment_no", "pin", "userid", "user_id"
];

async function test() {
  console.log(`Target: ${url} (Fuzzing Payload Keys)\n`);
  
  for (const key of keys_to_try) {
    const data = { ...common };
    data[key] = username;
    
    try {
      console.log(`Trying key: ${key} ...`);
      // Try JSON
      let response = await axios.post(url, data, {
        headers: { "Content-Type": "application/json" },
        validateStatus: () => true
      });
      if (response.status !== 500 && response.status !== 404) {
          console.log(`SUCCESS with JSON key '${key}'! Status: ${response.status}`);
          console.log(response.data);
      }

      // Try FORM
      response = await axios.post(url, qs.stringify(data), {
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        validateStatus: () => true
      });
      if (response.status !== 500 && response.status !== 404) {
          console.log(`SUCCESS with FORM key '${key}'! Status: ${response.status}`);
          console.log(response.data);
      }
    } catch (err) {
      // ignore network errors for now
    }
  }
}

test();
