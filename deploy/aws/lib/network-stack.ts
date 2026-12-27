import * as cdk from "aws-cdk-lib";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import type { Construct } from "constructs";
import type { EnvironmentConfig } from "./config";

/* VPC, subnets, NAT, VPC endpoints, and the security groups that encode the
 * network policy:
 *   internet -> ALB only; ALB -> API :8000 only; {API, worker} -> ClamAV :3310;
 *   {API, worker, dispatcher, migrate} -> RDS :5432 and Redis :6379;
 *   tasks have no public IPs; all other egress leaves via NAT.
 */
export class NetworkStack extends cdk.Stack {
  public readonly vpc: ec2.Vpc;
  public readonly albSg: ec2.SecurityGroup;
  public readonly apiSg: ec2.SecurityGroup;
  public readonly workerSg: ec2.SecurityGroup;
  public readonly dispatcherSg: ec2.SecurityGroup;
  public readonly migrateSg: ec2.SecurityGroup;
  public readonly clamavSg: ec2.SecurityGroup;
  public readonly rdsSg: ec2.SecurityGroup;
  public readonly redisSg: ec2.SecurityGroup;

  /* Pinned AZs keep synth deterministic and credential-free (no
   * DescribeAvailabilityZones context lookup at synth time). */
  public get availabilityZones(): string[] {
    return [`${this.region}a`, `${this.region}b`];
  }

  constructor(scope: Construct, id: string, config: EnvironmentConfig, props?: cdk.StackProps) {
    super(scope, id, props);

    this.vpc = new ec2.Vpc(this, "Vpc", {
      ipAddresses: ec2.IpAddresses.cidr(config.vpcCidr),
      maxAzs: 2,
      natGateways: config.natGateways,
      subnetConfiguration: [
        { name: "public", subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 },
        { name: "private", subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS, cidrMask: 20 },
        { name: "isolated", subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 24 },
      ],
    });

    this.vpc.addFlowLog("FlowLog", {
      destination: ec2.FlowLogDestination.toCloudWatchLogs(),
      trafficType: ec2.FlowLogTrafficType.REJECT,
    });

    // Gateway endpoints are free and carry the bulk of the object traffic,
    // so S3 is unconditional.
    this.vpc.addGatewayEndpoint("S3Endpoint", { service: ec2.GatewayVpcEndpointAwsService.S3 });

    // Interface endpoints keep ECR/Logs/Secrets traffic off the NAT gateway.
    // They are billed per endpoint per AZ per hour whether or not they carry
    // traffic: four endpoints across two subnets cost ~$58/month, while the
    // traffic they divert measured ~1.3 GB/month — roughly $0.06 at NAT's
    // per-GB rate. Since the tasks already sit behind a NAT gateway that
    // reaches the same APIs, this is off by default and gated on config so
    // an environment with a private-egress compliance requirement can turn
    // it back on without rediscovering the trade-off.
    if (config.privateAwsEndpoints) {
      this.vpc.addInterfaceEndpoint("EcrApiEndpoint", { service: ec2.InterfaceVpcEndpointAwsService.ECR });
      this.vpc.addInterfaceEndpoint("EcrDkrEndpoint", { service: ec2.InterfaceVpcEndpointAwsService.ECR_DOCKER });
      this.vpc.addInterfaceEndpoint("LogsEndpoint", { service: ec2.InterfaceVpcEndpointAwsService.CLOUDWATCH_LOGS });
      this.vpc.addInterfaceEndpoint("SecretsEndpoint", { service: ec2.InterfaceVpcEndpointAwsService.SECRETS_MANAGER });
    }

    const sg = (name: string, description: string): ec2.SecurityGroup =>
      new ec2.SecurityGroup(this, name, { vpc: this.vpc, description, allowAllOutbound: true });

    this.albSg = sg("AlbSg", "RFPilot ALB");
    // Static, unconditional on config context: previously these came only
    // from app-stack.ts's addListener() auto-managed connections, which
    // exist only when `-c certificateArn=...` is passed. A manual
    // Network/Data-only deploy (no certificateArn context) synthesizes
    // app-stack.ts in HTTP-only bootstrap mode, silently dropping the 443
    // rule from this shared stack and breaking HTTPS in prod (2026-08-10).
    this.albSg.addIngressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(80), "Allow from anyone on port 80");
    this.albSg.addIngressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443), "Allow from anyone on port 443");
    this.apiSg = sg("ApiSg", "RFPilot API tasks");
    this.workerSg = sg("WorkerSg", "RFPilot durable worker tasks");
    this.dispatcherSg = sg("DispatcherSg", "RFPilot dispatcher tasks");
    this.migrateSg = sg("MigrateSg", "RFPilot one-off migration tasks");
    this.clamavSg = sg("ClamavSg", "RFPilot ClamAV service");

    // Data-store security groups deliberately allow no outbound; they only
    // ever answer inbound connections from application tasks.
    this.rdsSg = new ec2.SecurityGroup(this, "RdsSg", {
      vpc: this.vpc,
      description: "RFPilot RDS PostgreSQL",
      allowAllOutbound: false,
    });
    this.redisSg = new ec2.SecurityGroup(this, "RedisSg", {
      vpc: this.vpc,
      description: "RFPilot ElastiCache Redis",
      allowAllOutbound: false,
    });

    this.apiSg.addIngressRule(this.albSg, ec2.Port.tcp(8000), "ALB to API");
    this.clamavSg.addIngressRule(this.apiSg, ec2.Port.tcp(3310), "API scans (vendor uploads, manual rescan)");
    this.clamavSg.addIngressRule(this.workerSg, ec2.Port.tcp(3310), "Worker scans (source security jobs)");

    for (const [name, appSg] of [
      ["api", this.apiSg],
      ["worker", this.workerSg],
      ["dispatcher", this.dispatcherSg],
      ["migrate", this.migrateSg],
    ] as const) {
      this.rdsSg.addIngressRule(appSg, ec2.Port.tcp(5432), `${name} to PostgreSQL`);
      this.redisSg.addIngressRule(appSg, ec2.Port.tcp(6379), `${name} to Redis`);
    }
  }
}
