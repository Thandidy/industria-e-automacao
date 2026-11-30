// lib/widgets/config_chefe_dialog.dart

import 'dart:async';
import 'dart:math';
import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';
import '../providers/auth_provider.dart';
import '../services/api_service.dart';
import '../utils/constants.dart';
import '../utils/validators.dart';
import 'enter_confirm_wrapper.dart';
import 'snackbar_helper.dart';

enum _EtapaConfigChefe {
  dadosEAutenticacao,
  validacaoOtp,
}

/// Modal exclusivo do Gestor Industrial para alterar TELEFONE_CHEFE e EMAIL_CHEFE
/// mediante autenticação em dois fatores (Senha do Gestor + OTP de 6 dígitos).
class ConfigChefeDialog extends StatefulWidget {
  const ConfigChefeDialog({super.key});

  @override
  State<ConfigChefeDialog> createState() => _ConfigChefeDialogState();
}

class _ConfigChefeDialogState extends State<ConfigChefeDialog> {
  final _formKeyDados = GlobalKey<FormState>();
  final _formKeyOtp = GlobalKey<FormState>();

  final _telefoneController = TextEditingController();
  final _emailController = TextEditingController();
  final _senhaGestorController = TextEditingController();
  final _codigoOtpController = TextEditingController();

  _EtapaConfigChefe _etapa = _EtapaConfigChefe.dadosEAutenticacao;
  bool _carregandoInicial = true;
  bool _processando = false;
  bool _obscureSenha = true;

  String _telefoneAtual = '';
  String _emailAtual = '';
  bool _usandoPadraoTelefone = true;
  bool _usandoPadraoEmail = true;
  String? _atualizadoPorNome;

  String _canalOtp = 'whatsapp'; // 'whatsapp' | 'email'
  String? _solicitacaoDocId;
  String _destinatarioMascarado = '';

  Timer? _timerExpira;
  int _segundosRestantes = 900;
  Timer? _timerCooldown;
  int _cooldownReenvio = 0;

  @override
  void initState() {
    super.initState();
    _carregarConfigAtual();
  }

  @override
  void dispose() {
    _timerExpira?.cancel();
    _timerCooldown?.cancel();
    _telefoneController.dispose();
    _emailController.dispose();
    _senhaGestorController.dispose();
    _codigoOtpController.dispose();
    super.dispose();
  }

  Future<void> _carregarConfigAtual() async {
    setState(() => _carregandoInicial = true);

    String tel = '';
    String email = '';
    bool padraoTel = true;
    bool padraoEmail = true;
    String? atualizadoPor;

    // 1. Tenta obter do endpoint /api/config-chefe (retorna Firestore ou fallback do .env)
    final apiResp = await ApiService.obterConfigChefe();
    if (!apiResp.containsKey('erro')) {
      tel = (apiResp['telefoneChefe'] ?? '').toString().trim();
      email = (apiResp['emailChefe'] ?? '').toString().trim();
      padraoTel = apiResp['usandoPadraoTelefone'] == true;
      padraoEmail = apiResp['usandoPadraoEmail'] == true;
      atualizadoPor = apiResp['atualizadoPorNome']?.toString();
    } else {
      // 2. Fallback direto ao Firestore caso a API HTTP local esteja offline
      try {
        final doc = await FirebaseFirestore.instance
            .collection('config')
            .doc('chefe')
            .get();
        if (doc.exists) {
          final data = doc.data() ?? {};
          tel = (data['telefoneChefe'] ?? '').toString().trim();
          email = (data['emailChefe'] ?? '').toString().trim();
          padraoTel = tel.isEmpty;
          padraoEmail = email.isEmpty;
          atualizadoPor = data['atualizadoPorNome']?.toString();
        }
      } catch (_) {}
    }

    if (!mounted) return;
    setState(() {
      _telefoneAtual = tel;
      _emailAtual = email;
      _usandoPadraoTelefone = padraoTel;
      _usandoPadraoEmail = padraoEmail;
      _atualizadoPorNome = atualizadoPor;
      _telefoneController.text = tel;
      _emailController.text = email;

      if (tel.isEmpty && email.isNotEmpty) {
        _canalOtp = 'email';
      } else {
        _canalOtp = 'whatsapp';
      }
      _carregandoInicial = false;
    });
  }

  String _normalizarTelefone(String tel) {
    final digitos = tel.replaceAll(RegExp(r'\D'), '');
    if (digitos.isEmpty) return '';
    if (digitos.length == 10 || digitos.length == 11) {
      return '55$digitos';
    }
    return digitos;
  }

  String _mascararTelefone(String tel) {
    var digitos = tel.replaceAll(RegExp(r'\D'), '');
    if (digitos.isEmpty) return '(não configurado)';
    if (digitos.startsWith('55') &&
        (digitos.length == 12 || digitos.length == 13)) {
      digitos = digitos.substring(2);
    }
    if (digitos.length >= 10) {
      final ddd = digitos.substring(0, 2);
      final ultimos4 = digitos.substring(digitos.length - 4);
      return '($ddd) *****-$ultimos4';
    }
    return '****-${digitos.substring(max(0, digitos.length - 4))}';
  }

  String _mascararEmail(String email) {
    if (!email.contains('@')) return email.isEmpty ? '(não configurado)' : email;
    final partes = email.split('@');
    final nome = partes[0];
    final dominio = partes[1];
    if (nome.length <= 2) return '$nome***@$dominio';
    return '${nome.substring(0, 2)}***${nome.substring(nome.length - 1)}@$dominio';
  }

  void _iniciarContadores() {
    _timerExpira?.cancel();
    _segundosRestantes = 900;
    _timerExpira = Timer.periodic(const Duration(seconds: 1), (timer) {
      if (!mounted) {
        timer.cancel();
        return;
      }
      if (_segundosRestantes <= 1) {
        timer.cancel();
        setState(() => _segundosRestantes = 0);
      } else {
        setState(() => _segundosRestantes--);
      }
    });

    _timerCooldown?.cancel();
    _cooldownReenvio = 60;
    _timerCooldown = Timer.periodic(const Duration(seconds: 1), (timer) {
      if (!mounted) {
        timer.cancel();
        return;
      }
      if (_cooldownReenvio <= 1) {
        timer.cancel();
        setState(() => _cooldownReenvio = 0);
      } else {
        setState(() => _cooldownReenvio--);
      }
    });
  }

  String _gerarCodigo6Digitos() {
    final rng = Random.secure();
    return (100000 + rng.nextInt(900000)).toString();
  }

  Future<bool> _validarSenhaGestor(String userId, String senhaInformada) async {
    final firestore = FirebaseFirestore.instance;
    final doc = await firestore.collection('usuarios').doc(userId).get();
    if (!doc.exists) return false;
    final data = doc.data() ?? {};
    final senhaArmazenada = (data['senha'] ?? '').toString();
    if (senhaArmazenada.isEmpty) return false;
    return senhaArmazenada == senhaInformada;
  }

  void _mostrarAviso(String message, {bool isError = false, bool isSuccess = false}) {
    SnackbarHelper.showSnackbar(
      context: context,
      message: message,
      isError: isError,
      isSuccess: isSuccess,
    );
  }

  Future<void> _solicitarCodigoOtp({bool reenvio = false}) async {
    if (!reenvio && !(_formKeyDados.currentState?.validate() ?? false)) return;

    final auth = context.read<AuthProvider>();
    final usuario = auth.usuario;
    if (usuario == null || !usuario.can(AppPermission.alterarContatoChefe)) {
      _mostrarAviso(
        'Acesso negado: apenas o Gestor Industrial pode alterar este contato.',
        isError: true,
      );
      return;
    }

    final novoTel = _normalizarTelefone(_telefoneController.text.trim());
    final novoEmail = _emailController.text.trim();

    if (novoTel.isEmpty && novoEmail.isEmpty) {
      _mostrarAviso(
        'Informe ao menos um telefone ou e-mail válido.',
        isError: true,
      );
      return;
    }

    // Verifica se o canal escolhido possui destino ativo
    final destinoWa = _telefoneAtual.isNotEmpty ? _telefoneAtual : novoTel;
    final destinoEmail = _emailAtual.isNotEmpty ? _emailAtual : novoEmail;

    if (_canalOtp == 'whatsapp' && destinoWa.isEmpty) {
      _mostrarAviso(
        'Não há telefone de WhatsApp configurado para envio do código.',
        isError: true,
      );
      return;
    }
    if (_canalOtp == 'email' && destinoEmail.isEmpty) {
      _mostrarAviso(
        'Não há e-mail configurado para envio do código.',
        isError: true,
      );
      return;
    }

    setState(() => _processando = true);

    try {
      // 1. Re-autenticação pela senha atual do Gestor
      if (!reenvio) {
        final senhaValida = await _validarSenhaGestor(
          usuario.id,
          _senhaGestorController.text,
        );
        if (!senhaValida) {
          if (mounted) {
            _mostrarAviso(
              'Senha do Gestor incorreta. Tente novamente.',
              isError: true,
            );
          }
          setState(() => _processando = false);
          return;
        }
      }

      final firestore = FirebaseFirestore.instance;

      // 2. Cancela solicitações anteriores pendentes deste usuário
      final anteriores = await firestore
          .collection('solicitacoes_alteracao_chefe')
          .where('solicitanteId', isEqualTo: usuario.id)
          .where('usado', isEqualTo: false)
          .get();

      for (final doc in anteriores.docs) {
        await doc.reference.update({'status': 'cancelado', 'usado': true});
      }

      // 3. Cria nova solicitação de OTP
      final codigo = _gerarCodigo6Digitos();
      final agora = DateTime.now();
      final expiraEm = agora.add(const Duration(minutes: 15));

      final docRef = await firestore
          .collection('solicitacoes_alteracao_chefe')
          .add({
        'solicitanteId': usuario.id,
        'solicitanteNome': usuario.nome,
        'canal': _canalOtp,
        'codigo': codigo,
        'telefoneDestino': destinoWa,
        'emailDestino': destinoEmail,
        'novoTelefone': novoTel,
        'novoEmail': novoEmail,
        'status': 'pendente',
        'usado': false,
        'tentativas': 0,
        'criadoEm': FieldValue.serverTimestamp(),
        'expiraEm': Timestamp.fromDate(expiraEm),
      });

      if (!mounted) return;
      setState(() {
        _solicitacaoDocId = docRef.id;
        _destinatarioMascarado = _canalOtp == 'whatsapp'
            ? _mascararTelefone(destinoWa)
            : _mascararEmail(destinoEmail);
        _etapa = _EtapaConfigChefe.validacaoOtp;
        _codigoOtpController.clear();
        _processando = false;
      });
      _iniciarContadores();

      _mostrarAviso(
        'Código de 6 dígitos enviado para $_destinatarioMascarado.',
        isSuccess: true,
      );
    } catch (e) {
      if (mounted) {
        setState(() => _processando = false);
        _mostrarAviso('Erro ao solicitar código: $e', isError: true);
      }
    }
  }

  Future<void> _confirmarCodigoESalvar() async {
    if (!(_formKeyOtp.currentState?.validate() ?? false)) return;
    if (_solicitacaoDocId == null) return;

    final auth = context.read<AuthProvider>();
    final usuario = auth.usuario;
    if (usuario == null || !usuario.can(AppPermission.alterarContatoChefe)) {
      return;
    }

    setState(() => _processando = true);

    try {
      final firestore = FirebaseFirestore.instance;
      final docRef = firestore
          .collection('solicitacoes_alteracao_chefe')
          .doc(_solicitacaoDocId);
      final snap = await docRef.get();

      if (!snap.exists) {
        throw Exception('Solicitação não encontrada. Reinicie o processo.');
      }

      final dados = snap.data() ?? {};
      final usado = dados['usado'] == true;
      final tentativas = (dados['tentativas'] as int?) ?? 0;
      final codigoCorreto = (dados['codigo'] ?? '').toString();
      final expiraTs = dados['expiraEm'] as Timestamp?;

      if (usado) {
        throw Exception('Este código já foi utilizado ou cancelado.');
      }
      if (tentativas >= 5) {
        await docRef.update({'status': 'bloqueado', 'usado': true});
        throw Exception('Limite de tentativas excedido. Solicite um novo código.');
      }
      if (expiraTs != null && DateTime.now().isAfter(expiraTs.toDate())) {
        await docRef.update({'status': 'expirado', 'usado': true});
        throw Exception('Código expirado. Solicite um novo código.');
      }

      final codigoDigitado = _codigoOtpController.text.trim();
      if (codigoDigitado != codigoCorreto) {
        final novasTentativas = tentativas + 1;
        await docRef.update({
          'tentativas': novasTentativas,
          if (novasTentativas >= 5) 'status': 'bloqueado',
          if (novasTentativas >= 5) 'usado': true,
        });
        if (mounted) {
          setState(() => _processando = false);
          _mostrarAviso(
            'Código incorreto. Tentativa $novasTentativas de 5.',
            isError: true,
          );
        }
        return;
      }

      final novoTel = (dados['novoTelefone'] ?? '').toString().trim();
      final novoEmail = (dados['novoEmail'] ?? '').toString().trim();
      final telefoneMudou = novoTel != _telefoneAtual;

      // 1. Consome o OTP
      await docRef.update({
        'usado': true,
        'status': 'concluido',
        'concluidoEm': FieldValue.serverTimestamp(),
      });

      // 2. Atualiza config/chefe no Firestore (o bot escuta em tempo real)
      await firestore.collection('config').doc('chefe').set({
        'telefoneChefe': novoTel,
        'emailChefe': novoEmail,
        if (telefoneMudou) 'lidChefe': '',
        'atualizadoEm': FieldValue.serverTimestamp(),
        'atualizadoPorId': usuario.id,
        'atualizadoPorNome': usuario.nome,
      }, SetOptions(merge: true));

      // 3. Registra auditoria
      await firestore.collection('auditoria_config').add({
        'tipo': 'alteracao_contato_chefe',
        'telefoneAnterior': _telefoneAtual,
        'telefoneNovo': novoTel,
        'emailAnterior': _emailAtual,
        'emailNovo': novoEmail,
        'usuarioId': usuario.id,
        'usuarioNome': usuario.nome,
        'canalOtp': _canalOtp,
        'criadoEm': FieldValue.serverTimestamp(),
      });

      // 4. Notifica números/e-mail envolvidos (best-effort)
      ApiService.notificarAlteracaoChefe(
        telefoneAnterior: _telefoneAtual,
        telefoneNovo: novoTel,
        emailAnterior: _emailAtual,
        emailNovo: novoEmail,
        alteradoPorNome: usuario.nome,
      );

      if (!mounted) return;
      _mostrarAviso(
        'Contato do Chefe atualizado com sucesso!',
        isSuccess: true,
      );
      Navigator.of(context).pop(true);
    } catch (e) {
      if (mounted) {
        setState(() => _processando = false);
        _mostrarAviso(
          e.toString().replaceFirst('Exception: ', ''),
          isError: true,
        );
      }
    }
  }

  String _formatarTempo(int segundos) {
    final min = (segundos ~/ 60).toString().padLeft(2, '0');
    final seg = (segundos % 60).toString().padLeft(2, '0');
    return '$min:$seg';
  }

  @override
  Widget build(BuildContext context) {
    final VoidCallback? onEnterConfirm = (_carregandoInicial || _processando)
        ? null
        : (_etapa == _EtapaConfigChefe.dadosEAutenticacao
            ? () => _solicitarCodigoOtp()
            : _confirmarCodigoESalvar);

    return EnterConfirmWrapper(
      onConfirm: onEnterConfirm,
      child: Dialog(
      shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(16)),
      child: Container(
        constraints: const BoxConstraints(maxWidth: 480),
        padding: const EdgeInsets.all(24),
        child: SingleChildScrollView(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              // Cabeçalho
              Row(
                children: [
                  Container(
                    padding: const EdgeInsets.all(10),
                    decoration: BoxDecoration(
                      color: const Color(0xFF10B981).withValues(alpha: 0.14),
                      borderRadius: BorderRadius.circular(10),
                    ),
                    child: const Icon(
                      Icons.security_update_good,
                      color: Color(0xFF10B981),
                      size: 24,
                    ),
                  ),
                  const SizedBox(width: 12),
                  const Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(
                          'Contato do Chefe (Notificações)',
                          style: TextStyle(
                            fontSize: 17,
                            fontWeight: FontWeight.bold,
                          ),
                        ),
                        Text(
                          'Alteração protegida por senha e código OTP',
                          style: TextStyle(fontSize: 12, color: Colors.grey),
                        ),
                      ],
                    ),
                  ),
                  IconButton(
                    icon: const Icon(Icons.close),
                    onPressed: _processando
                        ? null
                        : () => Navigator.of(context).pop(),
                  ),
                ],
              ),
              const Divider(height: 24),

              if (_carregandoInicial)
                const Padding(
                  padding: EdgeInsets.symmetric(vertical: 32),
                  child: Center(child: CircularProgressIndicator()),
                )
              else if (_etapa == _EtapaConfigChefe.dadosEAutenticacao)
                _buildEtapaDados()
              else
                _buildEtapaOtp(),
            ],
          ),
        ),
      ),
    ),
    );
  }

  Widget _buildEtapaDados() {
    return Form(
      key: _formKeyDados,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          // Resumo da configuração ativa
          Container(
            padding: const EdgeInsets.all(12),
            decoration: BoxDecoration(
              color: Colors.grey.withValues(alpha: 0.08),
              borderRadius: BorderRadius.circular(10),
              border: Border.all(color: Colors.grey.withValues(alpha: 0.25)),
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                const Text(
                  'CONFIGURAÇÃO ATUAL EM USO',
                  style: TextStyle(
                    fontSize: 11,
                    fontWeight: FontWeight.bold,
                    letterSpacing: 0.6,
                    color: Colors.grey,
                  ),
                ),
                const SizedBox(height: 6),
                Row(
                  children: [
                    const Icon(Icons.phone_android, size: 15, color: Colors.green),
                    const SizedBox(width: 6),
                    Expanded(
                      child: Text(
                        _telefoneAtual.isNotEmpty
                            ? _telefoneAtual
                            : 'Não configurado',
                        style: const TextStyle(
                          fontSize: 13,
                          fontWeight: FontWeight.w600,
                        ),
                      ),
                    ),
                    _OrigemBadge(isPadrao: _usandoPadraoTelefone),
                  ],
                ),
                const SizedBox(height: 4),
                Row(
                  children: [
                    const Icon(Icons.email_outlined, size: 15, color: Colors.blue),
                    const SizedBox(width: 6),
                    Expanded(
                      child: Text(
                        _emailAtual.isNotEmpty
                            ? _emailAtual
                            : 'Não configurado',
                        style: const TextStyle(
                          fontSize: 13,
                          fontWeight: FontWeight.w600,
                        ),
                      ),
                    ),
                    _OrigemBadge(isPadrao: _usandoPadraoEmail),
                  ],
                ),
                if (_atualizadoPorNome != null &&
                    _atualizadoPorNome!.isNotEmpty) ...[
                  const SizedBox(height: 6),
                  Text(
                    'Última alteração por: $_atualizadoPorNome',
                    style: const TextStyle(fontSize: 11, color: Colors.grey),
                  ),
                ],
              ],
            ),
          ),
          const SizedBox(height: 16),

          // Novo Telefone
          TextFormField(
            controller: _telefoneController,
            keyboardType: TextInputType.phone,
            inputFormatters: [FilteringTextInputFormatter.digitsOnly],
            decoration: const InputDecoration(
              labelText: 'Telefone do Chefe (WhatsApp com DDI/DDD)',
              hintText: 'Ex: 5513996949822',
              prefixIcon: Icon(Icons.phone),
              border: OutlineInputBorder(),
            ),
            validator: (value) {
              final digits = (value ?? '').replaceAll(RegExp(r'\D'), '');
              if (digits.isEmpty && _emailController.text.trim().isEmpty) {
                return 'Informe o telefone ou o e-mail';
              }
              if (digits.isNotEmpty && (digits.length < 10 || digits.length > 15)) {
                return 'Telefone inválido (use DDD + número, ex: 5513996949822)';
              }
              return null;
            },
          ),
          const SizedBox(height: 12),

          // Novo E-mail
          TextFormField(
            controller: _emailController,
            keyboardType: TextInputType.emailAddress,
            decoration: const InputDecoration(
              labelText: 'E-mail do Chefe',
              hintText: 'Ex: chefe@empresa.com',
              prefixIcon: Icon(Icons.email_outlined),
              border: OutlineInputBorder(),
            ),
            validator: (value) {
              final text = (value ?? '').trim();
              if (text.isEmpty && _telefoneController.text.trim().isEmpty) {
                return 'Informe o e-mail ou o telefone';
              }
              if (text.isNotEmpty) {
                return Validators.email(text);
              }
              return null;
            },
          ),
          const SizedBox(height: 12),

          // Senha atual do Gestor
          TextFormField(
            controller: _senhaGestorController,
            obscureText: _obscureSenha,
            decoration: InputDecoration(
              labelText: 'Sua Senha Atual (Gestor Industrial)',
              prefixIcon: const Icon(Icons.lock_outline),
              border: const OutlineInputBorder(),
              suffixIcon: IconButton(
                icon: Icon(
                  _obscureSenha ? Icons.visibility_off : Icons.visibility,
                ),
                onPressed: () => setState(() => _obscureSenha = !_obscureSenha),
              ),
            ),
            validator: (value) =>
                Validators.campoObrigatorio(value, 'Senha do Gestor'),
          ),
          const SizedBox(height: 14),

          // Canal de envio do código de 6 dígitos
          const Text(
            'Enviar código de verificação (6 dígitos) para:',
            style: TextStyle(fontSize: 12, fontWeight: FontWeight.w600),
          ),
          const SizedBox(height: 6),
          SegmentedButton<String>(
            segments: const [
              ButtonSegment(
                value: 'whatsapp',
                label: Text('WhatsApp Atual'),
                icon: Icon(Icons.chat, size: 16),
              ),
              ButtonSegment(
                value: 'email',
                label: Text('E-mail Atual'),
                icon: Icon(Icons.mail_outline, size: 16),
              ),
            ],
            selected: {_canalOtp},
            onSelectionChanged: (sel) {
              setState(() => _canalOtp = sel.first);
            },
          ),
          const SizedBox(height: 20),

          ElevatedButton.icon(
            onPressed: _processando ? null : () => _solicitarCodigoOtp(),
            icon: _processando
                ? const SizedBox(
                    width: 18,
                    height: 18,
                    child: CircularProgressIndicator(strokeWidth: 2),
                  )
                : const Icon(Icons.send),
            label: Text(
              _processando
                  ? 'Validando e enviando...'
                  : 'Solicitar Código de Confirmação',
            ),
            style: ElevatedButton.styleFrom(
              padding: const EdgeInsets.symmetric(vertical: 14),
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildEtapaOtp() {
    return Form(
      key: _formKeyOtp,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Container(
            padding: const EdgeInsets.all(14),
            decoration: BoxDecoration(
              color: Colors.blue.withValues(alpha: 0.08),
              borderRadius: BorderRadius.circular(10),
              border: Border.all(color: Colors.blue.withValues(alpha: 0.3)),
            ),
            child: Column(
              children: [
                Text(
                  'Código de 6 dígitos enviado via ${_canalOtp == 'whatsapp' ? 'WhatsApp' : 'E-mail'} para:',
                  style: const TextStyle(fontSize: 12, color: Colors.grey),
                  textAlign: TextAlign.center,
                ),
                const SizedBox(height: 4),
                Text(
                  _destinatarioMascarado,
                  style: const TextStyle(
                    fontSize: 15,
                    fontWeight: FontWeight.bold,
                  ),
                ),
                const SizedBox(height: 6),
                Text(
                  _segundosRestantes > 0
                      ? 'Expira em ${_formatarTempo(_segundosRestantes)}'
                      : 'Código expirado',
                  style: TextStyle(
                    fontSize: 12,
                    color: _segundosRestantes > 0 ? Colors.blue : Colors.red,
                    fontWeight: FontWeight.w600,
                  ),
                ),
              ],
            ),
          ),
          const SizedBox(height: 16),

          TextFormField(
            controller: _codigoOtpController,
            keyboardType: TextInputType.number,
            maxLength: 6,
            textAlign: TextAlign.center,
            style: const TextStyle(
              fontSize: 24,
              fontWeight: FontWeight.bold,
              letterSpacing: 8,
            ),
            inputFormatters: [FilteringTextInputFormatter.digitsOnly],
            decoration: const InputDecoration(
              labelText: 'Código de 6 dígitos',
              hintText: '000000',
              border: OutlineInputBorder(),
              counterText: '',
            ),
            validator: (value) {
              final text = (value ?? '').trim();
              if (text.length != 6) {
                return 'Digite os 6 dígitos do código';
              }
              return null;
            },
          ),
          const SizedBox(height: 16),

          ElevatedButton.icon(
            onPressed: _processando ? null : _confirmarCodigoESalvar,
            icon: _processando
                ? const SizedBox(
                    width: 18,
                    height: 18,
                    child: CircularProgressIndicator(strokeWidth: 2),
                  )
                : const Icon(Icons.verified),
            label: Text(
              _processando ? 'Salvando...' : 'Confirmar e Atualizar Contato',
            ),
            style: ElevatedButton.styleFrom(
              padding: const EdgeInsets.symmetric(vertical: 14),
            ),
          ),
          const SizedBox(height: 8),

          Row(
            mainAxisAlignment: MainAxisAlignment.spaceBetween,
            children: [
              TextButton(
                onPressed: _processando
                    ? null
                    : () => setState(
                          () => _etapa = _EtapaConfigChefe.dadosEAutenticacao,
                        ),
                child: const Text('Voltar'),
              ),
              TextButton(
                onPressed: (_processando || _cooldownReenvio > 0)
                    ? null
                    : () => _solicitarCodigoOtp(reenvio: true),
                child: Text(
                  _cooldownReenvio > 0
                      ? 'Reenviar em ${_cooldownReenvio}s'
                      : 'Reenviar código',
                ),
              ),
            ],
          ),
        ],
      ),
    );
  }
}

class _OrigemBadge extends StatelessWidget {
  final bool isPadrao;

  const _OrigemBadge({required this.isPadrao});

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
      decoration: BoxDecoration(
        color: isPadrao
            ? Colors.amber.withValues(alpha: 0.16)
            : Colors.green.withValues(alpha: 0.16),
        borderRadius: BorderRadius.circular(6),
      ),
      child: Text(
        isPadrao ? 'Padrão (.env)' : 'Personalizado',
        style: TextStyle(
          fontSize: 10,
          fontWeight: FontWeight.w600,
          color: isPadrao ? Colors.amber.shade800 : Colors.green.shade700,
        ),
      ),
    );
  }
}
