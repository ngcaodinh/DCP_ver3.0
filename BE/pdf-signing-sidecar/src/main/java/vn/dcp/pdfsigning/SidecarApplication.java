package vn.dcp.pdfsigning;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.security.PrivateKey;
import java.security.Security;
import java.security.cert.Certificate;
import java.security.cert.X509Certificate;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Base64;
import java.util.Calendar;
import java.util.Enumeration;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.TimeZone;
import org.apache.pdfbox.pdmodel.PDDocument;
import org.apache.pdfbox.pdmodel.interactive.digitalsignature.ExternalSigningSupport;
import org.apache.pdfbox.pdmodel.interactive.digitalsignature.PDSignature;
import org.apache.pdfbox.pdmodel.interactive.digitalsignature.SignatureOptions;
import org.bouncycastle.cert.jcajce.JcaCertStore;
import org.bouncycastle.asn1.DERSet;
import org.bouncycastle.asn1.cms.Attribute;
import org.bouncycastle.asn1.cms.AttributeTable;
import org.bouncycastle.asn1.ess.ESSCertIDv2;
import org.bouncycastle.asn1.ess.SigningCertificateV2;
import org.bouncycastle.asn1.nist.NISTObjectIdentifiers;
import org.bouncycastle.asn1.pkcs.PKCSObjectIdentifiers;
import org.bouncycastle.asn1.x509.AlgorithmIdentifier;
import org.bouncycastle.cms.CMSProcessableByteArray;
import org.bouncycastle.cms.DefaultSignedAttributeTableGenerator;
import org.bouncycastle.cms.CMSSignedDataGenerator;
import org.bouncycastle.cms.CMSTypedData;
import org.bouncycastle.operator.ContentSigner;
import org.bouncycastle.operator.jcajce.JcaContentSignerBuilder;
import org.bouncycastle.operator.jcajce.JcaDigestCalculatorProviderBuilder;
import org.bouncycastle.cms.jcajce.JcaSignerInfoGeneratorBuilder;
import org.bouncycastle.jce.provider.BouncyCastleProvider;

/**
 * Sidecar only signs a PDF supplied by the trusted backend. PDFBox saves each
 * signature as an incremental revision, preserving every earlier ByteRange.
 */
public final class SidecarApplication {
  private static final ObjectMapper JSON = new ObjectMapper();
  private static final int MAX_REQUEST_BYTES = 12 * 1024 * 1024;

  private SidecarApplication() { }

  public static void main(String[] args) throws IOException {
    Security.addProvider(new BouncyCastleProvider());
    int port = Integer.parseInt(System.getenv().getOrDefault("PORT", "8080"));
    HttpServer server = HttpServer.create(new InetSocketAddress("0.0.0.0", port), 0);
    server.createContext("/health", exchange -> writeJson(exchange, 200, Map.of("ok", true)));
    server.createContext("/signer-info", SidecarApplication::handleSignerInfo);
    server.createContext("/sign", SidecarApplication::handleSign);
    server.start();
  }

  private static void handleSignerInfo(HttpExchange exchange) throws IOException {
    if (!"GET".equals(exchange.getRequestMethod())) {
      exchange.getResponseHeaders().set("Allow", "GET");
      writeJson(exchange, 405, Map.of("errorCode", "METHOD_NOT_ALLOWED"));
      return;
    }
    String query = exchange.getRequestURI().getRawQuery();
    String role = query != null && query.contains("role=IMPLEMENTING_ORG") ? "IMPLEMENTING_ORG" : "FUND_ISSUER";
    try {
      SigningMaterial material = loadSigningMaterial(role);
      writeJson(exchange, 200, Map.of(
          "subject", material.certificate.getSubjectX500Principal().getName(),
          "validUntil", material.certificate.getNotAfter().toInstant().toString()));
    } catch (SigningException error) {
      writeJson(exchange, error.status, Map.of("errorCode", error.getMessage()));
    } catch (Exception error) {
      writeJson(exchange, 500, Map.of("errorCode", "SIGNING_FAILED"));
    }
  }

  private static void handleSign(HttpExchange exchange) throws IOException {
    if (!"POST".equals(exchange.getRequestMethod())) {
      exchange.getResponseHeaders().set("Allow", "POST");
      writeJson(exchange, 405, Map.of("errorCode", "METHOD_NOT_ALLOWED"));
      return;
    }
    try {
      byte[] requestBody = exchange.getRequestBody().readNBytes(MAX_REQUEST_BYTES + 1);
      if (requestBody.length > MAX_REQUEST_BYTES) throw new SigningException("REQUEST_TOO_LARGE", 413);
      JsonNode request = JSON.readTree(requestBody);
      String role = text(request, "signerRole");
      String documentBase64 = text(request, "documentBase64");
      String reason = optionalText(request, "reason", "DCP donation certificate");
      if (!"FUND_ISSUER".equals(role) && !"IMPLEMENTING_ORG".equals(role)) throw new SigningException("INVALID_SIGNER_ROLE", 400);
      byte[] document = Base64.getDecoder().decode(documentBase64);
      if (document.length == 0 || document.length > 8 * 1024 * 1024) throw new SigningException("INVALID_PDF", 400);
      SigningMaterial material = loadSigningMaterial(role);
      byte[] signedPdf = signIncrementally(document, material, reason);
      Map<String, Object> response = new LinkedHashMap<>();
      response.put("signedPdfBase64", Base64.getEncoder().encodeToString(signedPdf));
      response.put("certSubject", material.certificate.getSubjectX500Principal().getName());
      response.put("signedAt", Instant.now().toString());
      response.put("padesLevel", "B-B");
      response.put("tsaUsed", false);
      writeJson(exchange, 200, response);
    } catch (SigningException error) {
      writeJson(exchange, error.status, Map.of("errorCode", error.getMessage()));
    } catch (IllegalArgumentException error) {
      writeJson(exchange, 400, Map.of("errorCode", "INVALID_REQUEST"));
    } catch (Exception error) {
      writeJson(exchange, 500, Map.of("errorCode", "SIGNING_FAILED"));
    }
  }

  private static byte[] signIncrementally(byte[] pdf, SigningMaterial material, String reason) throws Exception {
    try (PDDocument document = PDDocument.load(new ByteArrayInputStream(pdf)); SignatureOptions options = new SignatureOptions(); ByteArrayOutputStream output = new ByteArrayOutputStream()) {
      options.setPreferredSignatureSize(65_536);
      PDSignature signature = new PDSignature();
      signature.setFilter(PDSignature.FILTER_ADOBE_PPKLITE);
      signature.setSubFilter(PDSignature.SUBFILTER_ETSI_CADES_DETACHED);
      signature.setName(material.certificate.getSubjectX500Principal().getName());
      signature.setReason(reason);
      Calendar signingTime = Calendar.getInstance(TimeZone.getTimeZone("UTC"));
      signature.setSignDate(signingTime);
      document.addSignature(signature, options);
      ExternalSigningSupport external = document.saveIncrementalForExternalSigning(output);
      external.setSignature(createCms(external.getContent(), material));
      return output.toByteArray();
    }
  }

  private static byte[] createCms(java.io.InputStream content, SigningMaterial material) throws Exception {
    CMSSignedDataGenerator generator = new CMSSignedDataGenerator();
    ContentSigner contentSigner = new JcaContentSignerBuilder("SHA256withRSA").setProvider("BC").build(material.privateKey);
    JcaSignerInfoGeneratorBuilder signerInfo = new JcaSignerInfoGeneratorBuilder(new JcaDigestCalculatorProviderBuilder().setProvider("BC").build());
    byte[] certificateDigest = MessageDigest.getInstance("SHA-256").digest(material.certificate.getEncoded());
    ESSCertIDv2 certificateId = new ESSCertIDv2(new AlgorithmIdentifier(NISTObjectIdentifiers.id_sha256), certificateDigest);
    Attribute signingCertificateV2 = new Attribute(PKCSObjectIdentifiers.id_aa_signingCertificateV2, new DERSet(new SigningCertificateV2(certificateId)));
    signerInfo.setSignedAttributeGenerator(new DefaultSignedAttributeTableGenerator(new AttributeTable(signingCertificateV2)));
    generator.addSignerInfoGenerator(signerInfo.build(contentSigner, material.certificate));
    generator.addCertificates(new JcaCertStore(material.chain));
    CMSTypedData signedContent = new CMSProcessableByteArray(content.readAllBytes());
    return generator.generate(signedContent, false).getEncoded();
  }

  private static SigningMaterial loadSigningMaterial(String role) throws Exception {
    String pathName = "FUND_ISSUER".equals(role) ? "DEMO_SIGNING_P12_PATH_DAO" : "DEMO_SIGNING_P12_PATH_ORG";
    String p12Path = System.getenv(pathName);
    String passphrase = System.getenv("DEMO_SIGNING_P12_PASSPHRASE");
    if (p12Path == null || p12Path.isBlank() || passphrase == null || passphrase.isBlank() || !Files.isRegularFile(Path.of(p12Path))) {
      throw new SigningException("SIGNING_CREDENTIAL_MISSING", 409);
    }
    KeyStore keyStore = KeyStore.getInstance("PKCS12");
    try (var input = Files.newInputStream(Path.of(p12Path))) { keyStore.load(input, passphrase.toCharArray()); }
    Enumeration<String> aliases = keyStore.aliases();
    while (aliases.hasMoreElements()) {
      String alias = aliases.nextElement();
      if (!keyStore.isKeyEntry(alias)) continue;
      PrivateKey key = (PrivateKey) keyStore.getKey(alias, passphrase.toCharArray());
      Certificate[] certificateChain = keyStore.getCertificateChain(alias);
      List<Certificate> chain = new ArrayList<>();
      for (Certificate certificate : certificateChain) chain.add(certificate);
      return new SigningMaterial(key, (X509Certificate) certificateChain[0], chain);
    }
    throw new SigningException("SIGNING_CREDENTIAL_MISSING", 409);
  }

  private static String text(JsonNode value, String field) throws SigningException {
    String result = optionalText(value, field, null);
    if (result == null || result.isBlank()) throw new SigningException("INVALID_REQUEST", 400);
    return result;
  }

  private static String optionalText(JsonNode value, String field, String fallback) {
    JsonNode node = value == null ? null : value.get(field);
    return node != null && node.isTextual() ? node.asText() : fallback;
  }

  private static void writeJson(HttpExchange exchange, int status, Object response) throws IOException {
    byte[] body = JSON.writeValueAsBytes(response);
    exchange.getResponseHeaders().set("Content-Type", "application/json; charset=utf-8");
    exchange.getResponseHeaders().set("Cache-Control", "no-store");
    exchange.sendResponseHeaders(status, body.length);
    exchange.getResponseBody().write(body);
    exchange.close();
  }

  private record SigningMaterial(PrivateKey privateKey, X509Certificate certificate, List<Certificate> chain) { }

  private static final class SigningException extends Exception {
    private final int status;
    private SigningException(String message, int status) { super(message); this.status = status; }
  }
}
