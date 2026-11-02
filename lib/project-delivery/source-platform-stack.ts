import { CfnOutput, RemovalPolicy, Stack, Tags, type StackProps } from 'aws-cdk-lib';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as s3 from 'aws-cdk-lib/aws-s3';
import type { Construct } from 'constructs';
import { SUPPORTED_REGIONS } from '../config/supported-regions.js';
import { boundedName } from '../config/names.js';

export interface SourcePlatformStackProps extends StackProps { installationId: string }
export class SourcePlatformStack extends Stack {
  constructor(scope: Construct, id: string, props: SourcePlatformStackProps) {
    const management = /^org-forge:(\d{12}):o-[a-z0-9]+$/.exec(props.installationId)?.[1];
    const account = props.env?.account; const region = props.env?.region;
    if (!management || !account || !/^\d{12}$/.test(account) || account === management || !region || !SUPPORTED_REGIONS.has(region)) throw new Error('controller store requires a concrete non-management source account/region environment');
    super(scope, id, props);
    Tags.of(this).add('org-forge:installation', props.installationId);
    const name = boundedName('org-forge-controller', [props.installationId, account, region], 63, 's3');
    const key = new kms.Key(this, 'ControllerKey', { enableKeyRotation: true, alias: `alias/${name}`, removalPolicy: RemovalPolicy.RETAIN });
    const bucket = new s3.Bucket(this, 'ControllerArtifacts', { bucketName: name, versioned: true,
      encryptionKey: key, enforceSSL: true, blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL, removalPolicy: RemovalPolicy.RETAIN });
    new CfnOutput(this, 'ControllerBucketName', { value: bucket.bucketName });
    new CfnOutput(this, 'ControllerKeyArn', { value: key.keyArn });
  }
}
