# The write check endpoint

## What it is for

Some changes need a second person's approval before the gateway makes them, for example resolving or reassigning an
incident. Before the gateway queues such a change, it asks ServiceNow, as the person asking, whether ServiceNow would
let that person make the change at all. If not, the gateway refuses at once and queues nothing. Without this check, an
approver could be asked to approve a change that ServiceNow would then refuse anyway.

The ServiceNow Table API has no "would this write be allowed?" call, so the check is a small Scripted REST API that an
instance administrator installs once. It writes nothing.

## Installing it

1. In ServiceNow, open **System Web Services > Scripted REST APIs** and create an API, for example with API ID
   `write_check` in your application scope.
2. Add a resource: HTTP method `POST`, relative path `/check`, "Requires authentication" on. Leave ACLs at the default
   so that any signed-in user may call it; it only answers for the caller.
3. Paste this script:

```javascript
(function process(request, response) {
  var body = request.body.data || {};
  var table = String(body.table || '');
  var sysId = String(body.sys_id || '');
  var fields = body.fields || {};
  // GlideRecordSecure applies the caller's own read and write ACLs.
  var gr = new GlideRecordSecure(table);
  if (!gr.isValid() || !gr.get(sysId)) {
    response.setStatus(404);
    return;
  }
  var allowed = gr.canWrite();
  for (var name in fields) {
    if (!gr.isValidField(name) || !gr.getElement(name).canWrite()) allowed = false;
  }
  response.setStatus(200);
  response.setBody({ allowed: allowed === true });
})(request, response);
```

4. Note the full path, for example `/api/x_aag/write_check/v1/check`, and set it on the gateway as
   `SERVICENOW_WRITE_CHECK_PATH`.

## What it answers, and what it does not

* It answers with the caller's own ACLs: the table, the record and each field. A record the caller cannot see is a 404,
  so the check never reveals that a hidden record exists.
* It does not run business rules or data policies, which only run on a real write. A change that passes the check can
  still be refused when it is applied after approval. The gateway already handles that: the apply fails, nothing is
  written, and the proposal is marked failed.
* If the setting is left out, the gateway queues changes without the check, exactly as before.
* A reply the gateway cannot read is treated as ServiceNow being unavailable, never as "allowed".
