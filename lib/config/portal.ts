import { isIP } from 'node:net';
import { domainToASCII } from 'node:url';
import { z } from 'zod';

// AWS WAF GeoMatchStatement.CountryCodes enum, not a generic ISO list.
// https://docs.aws.amazon.com/waf/latest/APIReference/API_GeoMatchStatement.html
const WAF_COUNTRY_CODES = new Set(`
  AF AX AL DZ AS AD AO AI AQ AG AR AM AW AU AT AZ BS BH BD BB BY BE BZ BJ BM
  BT BO BQ BA BW BV BR IO BN BG BF BI KH CM CA CV KY CF TD CL CN CX CC CO KM
  CG CD CK CR CI HR CU CW CY CZ DK DJ DM DO EC EG SV GQ ER EE ET FK FO FJ FI
  FR GF PF TF GA GM GE DE GH GI GR GL GD GP GU GT GG GN GW GY HT HM VA HN HK
  HU IS IN ID IR IQ IE IM IL IT JM JP JE JO KZ KE KI KP KR KW KG LA LV LB LS
  LR LY LI LT LU MO MK MG MW MY MV ML MT MH MQ MR MU YT MX FM MD MC MN ME MS
  MA MZ MM NA NR NP NL NC NZ NI NE NG NU NF MP NO OM PK PW PS PA PG PY PE PH
  PN PL PT PR QA RE RO RU RW BL SH KN LC MF PM VC WS SM ST SA SN RS SC SL SG
  SX SK SI SB SO ZA GS SS ES LK SD SR SJ SZ SE CH SY TW TJ TZ TH TL TG TK TO
  TT TN TR TM TC TV UG UA AE GB US UM UY UZ VU VE VN VG VI WF EH YE ZM ZW XK
`.trim().split(/\s+/));

const hostnameSchema = z.string().max(253).refine((hostname) => {
  const labels = hostname.split('.');
  if (labels.length < 2 || !labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))) return false;
  // Web URL parsing also interprets shortened and hexadecimal IPv4 forms as IPs.
  const ascii = domainToASCII(hostname);
  return ascii !== '' && isIP(ascii) === 0;
}, 'expected a DNS hostname without a URL, port, wildcard, IP address, or path');

export const portalConfigSchema = z.discriminatedUnion('enabled', [
  z.object({ enabled: z.literal(false) }).strict(),
  z.object({
    enabled: z.literal(true),
    allowedCountries: z.array(z.string().refine((country) => WAF_COUNTRY_CODES.has(country), 'expected an AWS WAF country code'))
      .min(1)
      .refine((countries) => new Set(countries).size === countries.length, 'duplicate allowed country'),
    hostname: hostnameSchema.optional(),
    // Keep enabled so a deployment can explicitly close an installed portal.
    suspended: z.literal(true).optional(),
  }).strict(),
]).default({ enabled: false });

export type PortalConfig = z.infer<typeof portalConfigSchema>;
