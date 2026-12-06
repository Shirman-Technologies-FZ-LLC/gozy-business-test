-- TEST data only: ACME's email domains for the company-QR activation.
update public.companies set email_domains = '{acme.test,acme.com}' where join_code = 'TEST-ACME';
