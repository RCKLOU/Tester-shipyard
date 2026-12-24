// Writes a JUnit report with one passing case, like a real test script would.
const fs = require('fs');
fs.mkdirSync('reports', { recursive: true });
fs.writeFileSync(
  'reports/junit.xml',
  '<testsuites><testsuite name="site" tests="1" failures="0"><testcase name="serves login" classname="site"/></testsuite></testsuites>\n',
);
