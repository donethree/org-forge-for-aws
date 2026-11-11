import * as cdk from 'aws-cdk-lib';
import * as codecommit from 'aws-cdk-lib/aws-codecommit';
import { Construct } from 'constructs';
import { boundedName } from '../config/names.js';
import { nativeSynthesizer } from '../bootstrap/native-synthesizer.js';

export interface AppReposStackProps extends cdk.StackProps {
  projects: { key: string; repository: string | false }[];
}

/** Retained application repositories; delivery and its local triggers are project-owned. */
export class AppReposStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: AppReposStackProps) {
    super(scope, id, { ...props, synthesizer: props.synthesizer ?? nativeSynthesizer() });
    for (const project of props.projects) {
      if (project.repository === false) continue;
      if (project.repository.toLowerCase() === 'organization') throw new Error(`project ${project.key}: repository name 'organization' is reserved`);
      const repo = new codecommit.Repository(this, boundedName('AppRepo', [project.key], 200, 'logical'), {
        repositoryName: project.repository, description: `Application source for ${project.key}`,
      });
      repo.applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);
    }
  }
}
