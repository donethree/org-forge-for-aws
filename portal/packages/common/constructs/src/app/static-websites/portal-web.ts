import { Bucket, BucketEncryption } from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';
import { privateWebsiteBucket } from '../../core/static-website.js';

/** Regional half of the generated website: no public config, deployer, or distribution. */
export class PortalWeb extends Construct {
  public readonly bucket: Bucket;

  constructor(scope: Construct, id: string) {
    super(scope, id);
    // S3-managed encryption needs no cross-region KMS policy for an OAC read.
    this.bucket = privateWebsiteBucket(this, {
      encryption: BucketEncryption.S3_MANAGED,
    });
  }
}
