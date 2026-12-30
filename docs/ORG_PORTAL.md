# Org Forge portal

The Org Forge portal gives existing `OrgAdmins` a read-only view of Projects,
Pipelines, Accounts, and estimated month-to-date Cost. It is off by default. You
can use the generated CloudFront URL or add your own hostname later.

## Before you enable the portal

- Use an installed [Org Forge organization](GETTING_STARTED.md) with IAM Identity
  Center enabled. To sign in, a user must be a direct member of `OrgAdmins`, and
  that group must have the existing `OrganizationAdmin` permission set assigned
  in `org-infra`. Assigning a user to the SAML application alone does not grant
  dashboard access.
- Choose the countries your administrators connect from, including the public
  exit locations of any corporate VPNs or proxies.
- Make sure the `org-infra` account has a CloudFront Free flat-rate plan slot
  available. AWS allows up to three Free subscriptions per account. The portal
  deploys its edge resources in `us-east-1` and its application in the
  organization home Region. Use your existing IAM Identity Center Region to
  configure SAML.

## Enable the portal on CloudFront

1. In `config/organization.config.ts`, add the portal configuration. For example:

   ```ts
   portal: {
     enabled: true,
     allowedCountries: ['US', 'CA', 'DE'],
   },
   ```

   Replace the examples with your own list of
   [two-letter AWS WAF country codes][country-codes]. The list must contain at
   least one country, with no duplicates. `EU`, AWS Region names, and wildcards
   are not accepted. Omit `hostname` to use the generated CloudFront URL.
2. [Publish the configuration through GitOps](GETTING_STARTED.md#5-make-ongoing-changes-through-gitops)
   and approve the source revision at `ApproveFoundation`. Portal deployment
   follows successful Reconcile and Imports, if configured. Use the generated
   portal URL, Assertion Consumer Service (ACS) URL, and SAML audience from the
   deployment outputs.
3. In your existing IAM Identity Center instance, create a
   [customer-managed SAML 2.0 application][saml-app]. Set the application ACS URL
   and audience to the exact outputs. If you set an application start URL, use
   the portal URL. Assign the existing `OrgAdmins` group to the application.
4. Configure a signed subject attribute that maps uniquely to a user in the
   organization's Identity Store. Supply the corresponding attribute name, the
   app's public IdP metadata, and the registered ACS URL in
   `config/portal-saml.json`. Publish and approve that update through the same
   pipeline. Do not put private keys or user credentials in the configuration.
5. When the deployment completes, open the generated portal URL and select
   **Sign in**. Sign-in remains closed if the deployment cannot verify the
   Free subscription, SAML configuration, or required account assignment.

## Use a custom hostname

1. Add `hostname: 'forge.example.com'` to the enabled portal configuration,
   keeping `allowedCountries`. Use the full hostname only; do not supply a
   hosted zone ID or certificate ARN. Publish and approve the change.
2. Give the nameservers from the deployment output to the administrator of the
   parent DNS zone. Have them publish an `NS` record for `forge.example.com`
   pointing to those nameservers. The portal creates the child zone; it does not
   change the parent zone. Do not overwrite an unrelated existing delegation.
3. After the parent delegation is in place, run and approve another pipeline
   execution for the same configuration. The portal requests and validates the
   ACM certificate, adds the alias to the existing CloudFront distribution, and
   associates the child zone with the existing Free subscription. Keep the ACM
   validation record for renewal. The generated URL remains canonical while DNS
   and TLS are pending.
4. Once the custom HTTPS endpoint is ready, update the ACS URL on the **same**
   Identity Center app to the exact custom-host ACS from the deployment output.
   Update the application start URL if you set one, but keep the audience and
   group assignment unchanged. Update the recorded ACS in
   `config/portal-saml.json` and publish and approve it to activate the alias.

After cutover, open the custom URL and sign in again. The generated CloudFront
URL still serves the site and does not redirect. Use the custom URL for sign-in:
there is one registered SAML callback, and sessions do not carry between
hostnames. To return to CloudFront for sign-in, coordinate the change back to
the generated ACS on the same SAML app with an approved configuration update
that updates the recorded ACS and removes `hostname`. There is no automatic
fallback. Remove the parent delegation only after the portal has switched back.

## Geographic access, WAF, and charges

The portal automatically enrolls its CloudFront distribution and dedicated AWS
WAF ACL in the [CloudFront Free flat-rate plan][free-plan] through
`AWS::PricingPlanManager::Subscription`. There is no separate subscription step
or paid fallback. The ACL blocks requests from unlisted or unknown countries and
applies Amazon IP Reputation, AWS Known Bad Inputs, and per-IP rate limiting.
The same rules apply on both hostnames. An allowed country does not bypass the
other WAF rules or sign-in. Users sharing a public IP also share the rate limit.

The edge plan does not make the whole portal free. CloudFront and WAF request
logs are not enabled. Regional services and application logs are billed
separately according to their own pricing; AWS service charges may also apply
before edge enrollment completes.

## View member-account cost

**Cost** shows the latest available USD estimate for the current month for each
member account, along with the metric timestamp. In the payer account, turn on
[Receive CloudWatch Billing Alerts][billing-metrics] if it is not already enabled.
You do not need to create a billing alarm. Missing or unreadable estimates show
**Unavailable**, not zero. The portal reads the metric when you open or refresh
the view; it does not use Cost Explorer, store billing data, or poll. Metric
reads count toward the payer's shared [CloudWatch API allowance][cloudwatch-pricing].

## Suspend access or troubleshoot

- **Suspend an installed portal:** Keep `enabled: true` and the existing country
  list, set `suspended: true`, and publish and approve that change. Once the
  blocking deployment completes, you can disable the feature to remove its
  pipeline actions. Disabling does not delete retained resources or cancel the
  subscription.
- **HTTP 403 before sign-in:** Check that your public egress IP is in an allowed
  country. If you share an exit IP with other users, traffic from that IP can
  also hit the rate limit.
- **Sign-in denied:** Use the current canonical URL. Check that Identity Center
  uses the exact current ACS and audience, that the signed attribute maps to
  your Identity Store user, and that you have the required group membership and
  account assignment.
- **Custom hostname still pending:** Check that the parent zone delegates to
  the exact output nameservers. Keep using the generated URL until delegation,
  TLS, and SAML setup are complete.
- **Free enrollment failed:** Check the deployment error for quota, eligibility,
  or Region restrictions. The portal does not open on a different plan.

[country-codes]: https://docs.aws.amazon.com/waf/latest/APIReference/API_GeoMatchStatement.html
[saml-app]: https://docs.aws.amazon.com/singlesignon/latest/userguide/customermanagedapps-set-up-your-own-app-saml2.html
[free-plan]: https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/flat-rate-pricing-plan.html
[billing-metrics]: https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/monitor_estimated_charges_with_cloudwatch.html
[cloudwatch-pricing]: https://aws.amazon.com/cloudwatch/pricing/
