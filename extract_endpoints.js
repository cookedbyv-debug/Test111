import fs from 'fs';

const content = fs.readFileSync('combined.min.js', 'utf8');

console.log("Searching for 'loginCtrl'...");
let idx = content.indexOf("loginCtrl");
if (idx !== -1) {
    // Dump the function definition
    console.log(content.substring(Math.max(0, idx - 100), Math.min(content.length, idx + 2000)));
} else {
    console.log("loginCtrl not found.");
}

console.log("\nSearching for '$http.post' calls with 'login'...");
// Look for any http post that might be login
// Regex for $http.post( followed by something with login
const matches = content.matchAll(/\$http\.post\(([^,]+),/g);
for (const match of matches) {
    if (match[1].includes("login") || match[1].includes("Auth")) {
        console.log("Found likely login call:", match[0], match[1]);
        const mIdx = match.index;
        console.log(content.substring(mIdx - 100, mIdx + 300));
    }
}
